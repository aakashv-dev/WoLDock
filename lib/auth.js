'use strict';

/**
 * Authentication for WoLDock.
 *
 * Three modes:
 *   password - built-in login screen, scrypt-hashed password, session cookie
 *   proxy    - trust an identity header set by a reverse proxy we trust
 *   none     - no gate (loopback development only)
 *
 * Everything here uses Node built-ins; no npm packages.
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

const SESSION_COOKIE = 'woldock_session';
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const REMEMBER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SHORT_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_FAILURES = 5;
const BASE_LOCKOUT_MS = 30 * 1000;
const MAX_LOCKOUT_MS = 15 * 60 * 1000;

const PUBLIC_FILES = new Set([
  '/login',
  '/login.html',
  '/login.css',
  '/login.js',
  '/api/health',
  '/manifest.webmanifest',
  '/sw.js',
  // Static code, no data: keeping it public lets the service worker precache
  // while logged out.
  '/styles.css',
  '/app.js',
]);

class AuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
  }
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function timingEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function scryptHash(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, SCRYPT.keylen, SCRYPT, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`;
  return fs
    .writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
    .then(() => fs.rename(tmp, file));
}

async function readJson(file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function normalizeIp(ip) {
  return String(ip || '').replace(/^::ffff:/, '');
}

class Auth {
  constructor(options = {}) {
    this.dataDir = options.dataDir;
    this.mode = options.mode || 'none';
    this.trustProxy = Boolean(options.trustProxy);
    this.proxyHeader = String(options.proxyHeader || 'x-auth-request-user').toLowerCase();
    this.trustedProxies = (options.trustedProxies || ['127.0.0.1', '::1']).map(normalizeIp);
    this.rememberTtlMs = options.rememberTtlMs || REMEMBER_TTL_MS;
    this.log = options.log || console;

    this.authFile = path.join(this.dataDir, 'auth.json');
    this.sessionsFile = path.join(this.dataDir, 'sessions.json');
    this.tokensFile = path.join(this.dataDir, 'tokens.json');

    this.credentials = null;
    this.sessions = new Map(); // sha256(token) -> session
    this.tokens = [];
    this.attempts = new Map(); // ip -> { failures, level, lockedUntil }
    this.setupCode = null;
    this.saveTimer = null;

    if (!['password', 'proxy', 'none'].includes(this.mode)) {
      throw new Error(`AUTH_MODE must be password, proxy or none (got "${this.mode}")`);
    }
  }

  get requiresAuth() {
    return this.mode !== 'none';
  }

  get needsSetup() {
    return this.mode === 'password' && !this.credentials;
  }

  async load() {
    await fs.mkdir(this.dataDir, { recursive: true });

    let migratedGeneration = false;

    if (this.mode === 'password') {
      const stored = await readJson(this.authFile);
      if (stored && stored.user && stored.salt && stored.hash) {
        this.credentials = stored;
        // Older files predate the session generation; create one now.
        if (!this.credentials.generation) {
          this.credentials.generation = crypto.randomBytes(16).toString('hex');
          await writeJsonAtomic(this.authFile, this.credentials);
          migratedGeneration = true;
        }
      }
    }

    const sessionFile = await readJson(this.sessionsFile);
    let stampedSessions = false;
    if (sessionFile && Array.isArray(sessionFile.sessions)) {
      const now = Date.now();
      for (const session of sessionFile.sessions) {
        if (!session.id || !session.user || !(session.expiresAt > now)) continue;
        // Adopt sessions created before the generation field existed.
        if (migratedGeneration && !session.generation) {
          session.generation = this.credentials.generation;
          stampedSessions = true;
        }
        this.sessions.set(session.id, session);
      }
    }
    if (stampedSessions) await this.persistSessions();

    const tokenFile = await readJson(this.tokensFile);
    if (tokenFile && Array.isArray(tokenFile.tokens)) {
      const now = Date.now();
      this.tokens = tokenFile.tokens.filter(
        (token) => !token.expiresAt || new Date(token.expiresAt).getTime() > now,
      );
    }

    // Container-friendly provisioning: WOLDOCK_PASSWORD + WOLDOCK_USER.
    if (this.needsSetup && process.env.WOLDOCK_PASSWORD) {
      await this.setCredentials(process.env.WOLDOCK_USER || 'admin', process.env.WOLDOCK_PASSWORD);
      this.log.log('[auth] admin account created from WOLDOCK_PASSWORD');
    }

    if (this.needsSetup) {
      const generated = process.env.WOLDOCK_SETUP_CODE || crypto.randomBytes(4).toString('hex');
      this.setupCode = generated.toUpperCase();
    }
  }

  /* ---------------- request helpers ---------------- */

  clientIp(req) {
    if (this.trustProxy) {
      const forwarded = req.headers['x-forwarded-for'];
      if (typeof forwarded === 'string' && forwarded.trim()) {
        return normalizeIp(forwarded.split(',')[0].trim());
      }
    }
    return normalizeIp(req.socket.remoteAddress);
  }

  isSecure(req) {
    if (req.socket.encrypted) return true;
    if (!this.trustProxy) return false;
    const proto = req.headers['x-forwarded-proto'];
    return typeof proto === 'string' && proto.split(',')[0].trim() === 'https';
  }

  cookies(req) {
    const header = req.headers.cookie;
    const jar = {};
    if (typeof header !== 'string') return jar;
    for (const part of header.split(';')) {
      const index = part.indexOf('=');
      if (index < 0) continue;
      const name = part.slice(0, index).trim();
      if (!name) continue;
      const raw = part.slice(index + 1).trim();
      try {
        jar[name] = decodeURIComponent(raw);
      } catch {
        jar[name] = raw;
      }
    }
    return jar;
  }

  bearer(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return null;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    return match ? match[1].trim() : null;
  }

  isPublicPath(pathname) {
    return (
      PUBLIC_FILES.has(pathname) ||
      pathname.startsWith('/icons/') ||
      pathname.startsWith('/setup/') ||
      pathname.startsWith('/api/auth/')
    );
  }

  /* ---------------- authentication ---------------- */

  authenticate(req) {
    if (this.mode === 'none') return { user: 'local', method: 'none' };

    if (this.mode === 'proxy') {
      const ip = normalizeIp(req.socket.remoteAddress);
      if (!this.trustedProxies.includes(ip)) return null;
      const value = req.headers[this.proxyHeader];
      const user = Array.isArray(value) ? value[0] : value;
      return user ? { user: String(user), method: 'proxy' } : null;
    }

    const bearer = this.bearer(req);
    if (bearer && this.tokens.length) {
      const hash = sha256(bearer);
      const token = this.tokens.find((entry) => timingEqual(entry.hash, hash));
      if (token) {
        if (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now()) {
          this.tokens = this.tokens.filter((entry) => entry.id !== token.id);
          this.saveTokensSoon();
          return null;
        }
        const now = Date.now();
        if (!token.lastUsedMs || now - token.lastUsedMs > 10 * 60 * 1000) {
          token.lastUsedMs = now;
          token.lastUsedAt = new Date(now).toISOString();
          this.saveTokensSoon();
        }
        return { user: `token:${token.name}`, method: 'token' };
      }
    }

    const raw = this.cookies(req)[SESSION_COOKIE];
    if (!raw) return null;

    const id = sha256(raw);
    const session = this.sessions.get(id);
    if (!session) return null;

    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(id);
      this.saveSessionsSoon();
      return null;
    }

    // A password change starts a new session generation, revoking every older
    // session — including this one — across processes.
    if (session.generation !== this.credentials?.generation) {
      this.sessions.delete(id);
      this.saveSessionsSoon();
      return null;
    }

    // Keep last-seen fresh in memory, but only touch the file occasionally.
    const now = Date.now();
    session.lastSeenAt = now;
    if (!session.lastSavedAt || now - session.lastSavedAt > 10 * 60 * 1000) {
      session.lastSavedAt = now;
      this.saveSessionsSoon();
    }
    return { user: session.user, method: 'session' };
  }

  /** Cookie value for a finished login/setup. */
  sessionCookie(session) {
    return { name: SESSION_COOKIE, token: session.token, maxAgeSeconds: session.maxAgeSeconds };
  }

  /* ---------------- login / setup ---------------- */

  assertNotLocked(ip) {
    const record = this.attempts.get(ip);
    if (record && record.lockedUntil > Date.now()) {
      const seconds = Math.ceil((record.lockedUntil - Date.now()) / 1000);
      const error = new AuthError(`Too many attempts. Try again in ${seconds}s.`, 429);
      error.retryAfter = seconds;
      throw error;
    }
  }

  recordFailure(ip) {
    const record = this.attempts.get(ip) || { failures: 0, level: 0, lockedUntil: 0 };
    record.failures += 1;
    if (record.failures >= MAX_FAILURES) {
      const lockout = Math.min(BASE_LOCKOUT_MS * 2 ** record.level, MAX_LOCKOUT_MS);
      record.lockedUntil = Date.now() + lockout;
      record.failures = 0;
      record.level += 1;
      this.log.warn(`[auth] ${MAX_FAILURES} failed attempts from ${ip}; locked for ${Math.round(lockout / 1000)}s`);
    }
    this.attempts.set(ip, record);
  }

  recordSuccess(ip) {
    this.attempts.delete(ip);
  }

  async login({ username, password, remember, ip }) {
    this.assertNotLocked(ip);
    if (this.needsSetup) throw new AuthError('No admin account yet. Finish setup first.', 409);
    if (!this.credentials) throw new AuthError('Password login is disabled.', 400);

    const submitted = String(password || '');
    const user = String(username || '').trim();
    const hash = await scryptHash(submitted, this.credentials.salt);

    const userOk = timingEqual(user, this.credentials.user);
    const passOk = timingEqual(hash.toString('hex'), this.credentials.hash);

    if (!userOk || !passOk) {
      this.recordFailure(ip);
      throw new AuthError('Wrong username or password.', 401);
    }

    this.recordSuccess(ip);
    return this.createSession(user, remember);
  }

  async setup({ code, username, password, ip }) {
    this.assertNotLocked(ip);
    if (!this.needsSetup) throw new AuthError('This instance is already configured.', 409);

    if (!this.setupCode || !timingEqual(String(code || '').trim().toUpperCase(), this.setupCode)) {
      this.recordFailure(ip);
      throw new AuthError('That setup code is not correct.', 403);
    }

    const name = String(username || '').trim() || 'admin';
    const secret = String(password || '');
    this.validatePassword(secret);

    await this.setCredentials(name, secret);
    this.setupCode = null;
    this.recordSuccess(ip);
    this.log.log(`[auth] admin account "${name}" created`);

    return this.createSession(name, true);
  }

  validatePassword(password) {
    if (password.length < 8) throw new AuthError('Password must be at least 8 characters.', 400);
    if (password.length > 200) throw new AuthError('Password must be 200 characters or fewer.', 400);
  }

  async setCredentials(username, password) {
    const name = String(username || 'admin').trim() || 'admin';
    this.validatePassword(String(password || ''));

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await scryptHash(password, salt);

    this.credentials = {
      user: name,
      salt,
      hash: hash.toString('hex'),
      params: { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen },
      // Bumping this invalidates every session created before the change.
      generation: crypto.randomBytes(16).toString('hex'),
      createdAt: new Date().toISOString(),
    };

    await fs.mkdir(this.dataDir, { recursive: true });
    await writeJsonAtomic(this.authFile, this.credentials);

    // A new password invalidates existing sessions.
    this.sessions.clear();
    await this.persistSessions();
    return this.credentials;
  }

  /**
   * Change the signed-in admin's password. Bumps the session generation, which
   * signs out every other client, then returns a fresh session so the caller
   * stays signed in.
   */
  async changePassword({ currentPassword, newPassword, ip }) {
    this.assertNotLocked(ip);
    if (!this.credentials) throw new AuthError('No admin account yet.', 409);

    const current = String(currentPassword || '');
    const next = String(newPassword || '');
    this.validatePassword(next);

    const hash = await scryptHash(current, this.credentials.salt);
    if (!timingEqual(hash.toString('hex'), this.credentials.hash)) {
      this.recordFailure(ip);
      throw new AuthError('Current password is incorrect.', 401);
    }
    if (current === next) {
      throw new AuthError('Choose a password different from the current one.', 400);
    }

    const user = this.credentials.user;
    await this.setCredentials(user, next);
    this.recordSuccess(ip);
    this.log.log(`[auth] password changed for "${user}"`);
    return this.createSession(user, true);
  }

  /* ---------------- sessions ---------------- */

  createSession(user, remember) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    const ttl = remember ? this.rememberTtlMs : SHORT_TTL_MS;

    this.sessions.set(sha256(token), {
      user,
      generation: this.credentials?.generation || null,
      createdAt: now,
      expiresAt: now + ttl,
      lastSeenAt: now,
    });
    this.saveSessionsSoon();

    return {
      token,
      user,
      maxAgeSeconds: remember ? Math.floor(ttl / 1000) : 0,
      expiresAt: now + ttl,
    };
  }

  logout(req) {
    const raw = this.cookies(req)[SESSION_COOKIE];
    if (!raw) return;
    if (this.sessions.delete(sha256(raw))) this.saveSessionsSoon();
  }

  saveSessionsSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persistSessions().catch((error) => this.log.warn('[auth] could not save sessions:', error.message));
    }, 250);
    this.saveTimer.unref?.();
  }

  async persistSessions() {
    const sessions = [...this.sessions.entries()].map(([id, session]) => ({ id, ...session }));
    await fs.mkdir(this.dataDir, { recursive: true });
    await writeJsonAtomic(this.sessionsFile, { sessions });
  }

  async flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      await this.persistSessions().catch(() => {});
    }
    await this.persistTokens().catch(() => {});
  }

  /**
   * Pick up credentials/tokens written by the CLI while the server is running
   * (`--set-password`, `--add-token`). Directory watching survives the atomic
   * rename that our writer uses.
   */
  watchDataFiles() {
    if (this.watcher) return;
    try {
      this.watcher = fsSync.watch(this.dataDir, (_event, filename) => {
        if (filename === 'tokens.json') this.scheduleReload('tokens');
        if (filename === 'auth.json' && this.mode === 'password') this.scheduleReload('credentials');
      });
      this.watcher.on('error', () => {});
      this.watcher.unref?.();
    } catch {
      /* watching is best effort */
    }
  }

  scheduleReload(kind) {
    const key = kind === 'tokens' ? 'tokensTimer' : 'credentialsTimer';
    clearTimeout(this[key]);
    this[key] = setTimeout(async () => {
      if (kind === 'tokens') {
        const data = await readJson(this.tokensFile);
        if (data && Array.isArray(data.tokens)) this.tokens = data.tokens;
      } else {
        const stored = await readJson(this.authFile);
        if (!stored || !stored.user || !stored.salt || !stored.hash) return;

        this.credentials = stored;
        if (!this.credentials.generation) {
          this.credentials.generation = crypto.randomBytes(16).toString('hex');
          await writeJsonAtomic(this.authFile, this.credentials);
        }

        // A password change in another process: drop sessions from the previous
        // generation immediately instead of waiting for their next request.
        let purged = false;
        for (const [id, session] of this.sessions) {
          if (session.generation !== this.credentials.generation) {
            this.sessions.delete(id);
            purged = true;
          }
        }
        if (purged) this.saveSessionsSoon();
      }
    }, 150);
    this[key].unref?.();
  }

  /* ---------------- API tokens ---------------- */

  async createToken(name, options = {}) {
    let expiresAt = null;
    if (options.expiresInDays !== undefined && options.expiresInDays !== null && options.expiresInDays !== '') {
      const days = Number(options.expiresInDays);
      if (!Number.isFinite(days) || days < 1 || days > 3650) {
        throw new AuthError('Token lifetime must be between 1 and 3650 days.', 400);
      }
      expiresAt = new Date(Date.now() + Math.round(days) * 24 * 60 * 60 * 1000).toISOString();
    }

    const raw = `wld_${crypto.randomBytes(32).toString('base64url')}`;
    const token = {
      id: crypto.randomUUID(),
      name: String(name || '').trim().slice(0, 40) || 'api token',
      hash: sha256(raw),
      prefix: raw.slice(0, 12),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      expiresAt,
    };
    this.tokens.push(token);
    await this.persistTokens();
    return { token: raw, meta: this.tokenMeta(token) };
  }

  listTokens() {
    return this.tokens.map((token) => this.tokenMeta(token));
  }

  tokenMeta(token) {
    const { hash, lastUsedMs, ...rest } = token;
    return rest;
  }

  async revokeToken(id) {
    const before = this.tokens.length;
    this.tokens = this.tokens.filter((token) => token.id !== id);
    if (this.tokens.length === before) return false;
    await this.persistTokens();
    return true;
  }

  saveTokensSoon() {
    if (this.tokenTimer) return;
    this.tokenTimer = setTimeout(() => {
      this.tokenTimer = null;
      this.persistTokens().catch(() => {});
    }, 2000);
    this.tokenTimer.unref?.();
  }

  async persistTokens() {
    await fs.mkdir(this.dataDir, { recursive: true });
    await writeJsonAtomic(this.tokensFile, { tokens: this.tokens });
  }
}

module.exports = { Auth, AuthError, SESSION_COOKIE };
