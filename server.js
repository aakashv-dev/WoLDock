'use strict';

/**
 * WoLDock server.
 *
 * Zero dependencies. Responsibilities:
 *   - serve the static dashboard from ./public
 *   - persist machines to ./data/machines.json
 *   - send Wake-on-LAN magic packets (UDP broadcast)
 *   - report online/offline state by pinging each machine
 *   - look up MAC addresses from the local ARP table
 */

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const dns = require('node:dns');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { Auth, AuthError, SESSION_COOKIE } = require('./lib/auth');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const PORT = Number(process.env.PORT) || 4321;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'machines.json');

const AUTH_MODE = (process.env.AUTH_MODE || (LOOPBACK_HOSTS.has(HOST) ? 'none' : 'password')).toLowerCase();
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const TRUSTED_PROXIES = (process.env.TRUSTED_PROXIES || '127.0.0.1,::1')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
const PROXY_AUTH_HEADER = process.env.PROXY_AUTH_HEADER || 'x-auth-request-user';
const REMEMBER_DAYS = Math.max(1, Math.min(365, Number(process.env.SESSION_DAYS) || 30));
const VERSION = require('./package.json').version;

const KEYS_DIR = path.join(DATA_DIR, 'keys');
const KNOWN_HOSTS_FILE = path.join(DATA_DIR, 'known_hosts');
const ACTIONS_LOG = path.join(DATA_DIR, 'actions.jsonl');
const POWER_COOLDOWN_MS = 5000;
const POWER_TIMEOUT_MS = 20000;

let auth = null;

const CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Content-Security-Policy', CSP);
  if (auth?.isSecure(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

function setSessionCookie(req, res, session) {
  const parts = [
    `${SESSION_COOKIE}=${session.token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (session.maxAgeSeconds) parts.push(`Max-Age=${session.maxAgeSeconds}`);
  if (auth?.isSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (auth?.isSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

const DEFAULT_BROADCAST = '255.255.255.255';
const WAKE_PORTS = (process.env.WOL_PORTS || '9,7')
  .split(',')
  .map((port) => Number(port.trim()))
  .filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
const WAKE_BURSTS = 3;
const WAKE_BURST_GAP_MS = 250;
const STATUS_TTL_MS = 4000;
const PING_TIMEOUT_MS = 1200;

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

let machines = [];

async function loadMachines() {
  try {
    const raw = await fs.readFile(DATA_FILE, 'utf8');
    // Some editors (and PowerShell) write a UTF-8 BOM; JSON.parse rejects it.
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (Array.isArray(parsed.machines)) {
      // Older files predate notes/url/favorite; fill in defaults.
      machines = parsed.machines.map((machine) => ({
        notes: '',
        url: '',
        favorite: false,
        ...machine,
      }));
    }
  } catch (err) {
    if (err.code === 'ENOENT') return;
    console.warn(
      `[data] could not read machines.json: ${err.message}\n` +
        '       Starting with an empty list. The file was left untouched so you can fix or recover it.',
    );
  }
}

let saveChain = Promise.resolve();

function saveMachines() {
  // Serialize writes so concurrent edits cannot interleave.
  saveChain = saveChain.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tmp = `${DATA_FILE}.tmp`;
    const body = JSON.stringify({ version: 1, machines }, null, 2);
    await fs.writeFile(tmp, body, 'utf8');
    await fs.rename(tmp, DATA_FILE);
  }).catch((err) => {
    console.error('[data] failed to save machines.json:', err.message);
  });
  return saveChain;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendAuthError(res, error) {
  if (error.retryAfter) res.setHeader('Retry-After', String(error.retryAfter));
  return sendJson(res, error.status || 400, { error: error.message });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function normalizeMac(input) {
  const hex = String(input || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(hex)) return null;
  return hex.match(/.{2}/g).join(':').toUpperCase();
}

function ipToInt(ip) {
  return ip.split('.').reduce((acc, octet) => ((acc << 8) + Number(octet)) >>> 0, 0);
}

function intToIp(value) {
  return [value >>> 24, (value >> 16) & 255, (value >> 8) & 255, value & 255].join('.');
}

/** Best-effort subnet broadcast for an address on one of this host's interfaces. */
function directedBroadcastFor(ip) {
  const target = ipToInt(ip);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const nic of list || []) {
      if (nic.family !== 'IPv4' || nic.internal) continue;
      const mask = ipToInt(nic.netmask);
      if ((target & mask) !== (ipToInt(nic.address) & mask)) continue;
      return intToIp(((ipToInt(nic.address) & mask) | (~mask >>> 0)) >>> 0);
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Ping                                                                */
/* ------------------------------------------------------------------ */

const IS_WINDOWS = process.platform === 'win32';

/**
 * Extract latency from a ping reply. A genuine echo reply always carries a TTL
 * field, unlike "Destination host unreachable", so that is the online signal.
 */
function parsePingReply(stdout) {
  const line = String(stdout)
    .split(/\r?\n/)
    .find((entry) => /ttl=\d+/i.test(entry));
  if (!line) return null;

  const match = /([=<])\s*(\d+(?:[.,]\d+)?)\s*ms/i.exec(line);
  if (!match) return { ms: null, lessThan: false };

  return {
    ms: Number(match[2].replace(',', '.')),
    lessThan: match[1] === '<',
  };
}

function pingHost(ip, timeoutMs = PING_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const args = IS_WINDOWS
      ? ['-n', '1', '-w', String(timeoutMs), ip]
      : ['-c', '1', '-W', String(Math.max(1, Math.ceil(timeoutMs / 1000))), ip];

    execFile('ping', args, { timeout: timeoutMs + 1200, windowsHide: true }, (err, stdout) => {
      const reply = parsePingReply(stdout);
      if (!reply) return resolve({ online: false, ms: null, lessThan: false });
      resolve({ online: true, ...reply });
    });
  });
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

let statusCache = { at: 0, data: null };
let lastSeenPersistedAt = 0;

async function collectStatus(force = false) {
  const fresh = Date.now() - statusCache.at < STATUS_TTL_MS;
  if (!force && fresh && statusCache.data) return statusCache.data;

  const results = await mapLimit(machines, 12, (machine) => pingHost(machine.ip));
  const checkedAt = new Date().toISOString();
  const data = {};
  let seenChanged = false;

  machines.forEach((machine, index) => {
    const result = results[index];
    if (result.online) {
      machine.lastSeenAt = checkedAt;
      seenChanged = true;
    }
    data[machine.id] = { ...result, lastSeenAt: machine.lastSeenAt || null, checkedAt };
  });

  // Persist "last seen" at most once a minute; losing up to a minute after a
  // crash is harmless and it avoids rewriting the file every poll.
  if (seenChanged && Date.now() - lastSeenPersistedAt > 60000) {
    lastSeenPersistedAt = Date.now();
    saveMachines();
  }

  statusCache = { at: Date.now(), data };
  return data;
}

/* ------------------------------------------------------------------ */
/* ARP lookup                                                          */
/* ------------------------------------------------------------------ */

// Windows arp -a:        192.168.1.1   aa-bb-cc-dd-ee-ff   dynamic
// Linux/macOS arp -an:   ? (192.168.1.1) at aa:bb:cc:dd:ee:ff [ether] on eth0
// /proc/net/arp:         192.168.1.1   0x1  0x2  aa:bb:cc:dd:ee:ff  *  eth0
const MAC_IN_ARP = /(\d{1,3}(?:\.\d{1,3}){3})\)?\s+.*?([0-9a-f]{2}(?:[:-][0-9a-f]{2}){5})/i;

async function readArpTable() {
  // The kernel table is the most reliable source on Linux and needs no binary.
  if (process.platform === 'linux') {
    try {
      const table = await fs.readFile('/proc/net/arp', 'utf8');
      if (table.trim()) return table;
    } catch {
      /* fall through to arp */
    }
  }

  return new Promise((resolve) => {
    const args = IS_WINDOWS ? ['-a'] : ['-an'];
    execFile('arp', args, { timeout: 4000, windowsHide: true }, (err, stdout) => {
      resolve(err && !stdout ? '' : String(stdout || ''));
    });
  });
}

function findMacInArp(table, ip) {
  for (const line of table.split(/\r?\n/)) {
    const match = MAC_IN_ARP.exec(line);
    if (!match) continue;
    if (match[1] === ip) {
      const mac = normalizeMac(match[2]);
      if (mac && mac !== 'FF:FF:FF:FF:FF:FF' && mac !== '00:00:00:00:00:00') return mac;
    }
  }
  return null;
}

async function detectMac(ip) {
  let mac = findMacInArp(await readArpTable(), ip);
  if (mac) return mac;

  // Not cached yet: nudge the host so the ARP table learns it, then retry.
  await pingHost(ip);
  await new Promise((r) => setTimeout(r, 600));
  mac = findMacInArp(await readArpTable(), ip);
  return mac;
}

function parseArpTable(table) {
  const entries = new Map();
  for (const line of table.split(/\r?\n/)) {
    const match = MAC_IN_ARP.exec(line);
    if (!match) continue;
    const mac = normalizeMac(match[2]);
    // /proc/net/arp lists failed neighbour lookups with an all-zero MAC.
    if (!mac || mac === 'FF:FF:FF:FF:FF:FF' || mac === '00:00:00:00:00:00') continue;
    if (!entries.has(match[1])) entries.set(match[1], mac);
  }
  return entries;
}

/* ------------------------------------------------------------------ */
/* Subnet discovery                                                    */
/* ------------------------------------------------------------------ */

const DISCOVER_CONCURRENCY = 48;
const DISCOVER_PING_TIMEOUT_MS = 450;

/** Default-route interface name on Linux, so Docker/Tailscale links don't win. */
async function readDefaultRouteInterface() {
  if (process.platform !== 'linux') return null;
  try {
    const table = await fs.readFile('/proc/net/route', 'utf8');
    for (const line of table.split('\n').slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length >= 2 && columns[1] === '00000000') return columns[0];
    }
  } catch {
    /* not Linux, or unreadable */
  }
  return null;
}

async function primaryIPv4() {
  const interfaces = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const nic of list || []) {
      if (nic.family !== 'IPv4' || nic.internal) continue;
      interfaces.push({ name, address: nic.address, netmask: nic.netmask });
    }
  }
  if (!interfaces.length) return null;

  const requested = process.env.DISCOVERY_INTERFACE;
  if (requested) {
    const match = interfaces.find((nic) => nic.name === requested);
    if (match) return match;
  }

  const routeInterface = await readDefaultRouteInterface();
  if (routeInterface) {
    const match = interfaces.find((nic) => nic.name === routeInterface);
    if (match) return match;
  }

  // Last resort: avoid obvious virtual links before falling back to the first.
  const virtual = /^(docker|br-|veth|virbr|tailscale|zt|wg|tun|tap|lo)/i;
  return interfaces.find((nic) => !virtual.test(nic.name)) || interfaces[0];
}

function parseCidr(value) {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(String(value || '').trim());
  if (!match || !IPV4_RE.test(match[1])) return null;

  const prefix = Number(match[2]);
  if (prefix < 22 || prefix > 30) return null;

  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return { network: ipToInt(match[1]) & mask, prefix, size: 2 ** (32 - prefix) };
}

function reverseName(ip) {
  return Promise.race([
    dns.promises.reverse(ip),
    new Promise((resolve) => setTimeout(() => resolve([]), 700)),
  ])
    .then((names) => (Array.isArray(names) && names.length ? names[0] : ''))
    .catch(() => '');
}

async function scanSubnet() {
  let network;
  let prefix;
  let ownAddress = null;

  const overrideValue = process.env.DISCOVERY_CIDR;
  if (overrideValue) {
    const parsed = parseCidr(overrideValue);
    if (!parsed) {
      throw Object.assign(
        new Error('DISCOVERY_CIDR must be a /22–/30 CIDR, e.g. 192.168.1.0/24'),
        { status: 500 },
      );
    }
    network = parsed.network;
    prefix = parsed.prefix;
  } else {
    const nic = await primaryIPv4();
    if (!nic) throw Object.assign(new Error('No IPv4 network interface found'), { status: 400 });

    // Scan the /24 around the chosen interface: predictable and fast.
    network = ipToInt(nic.address) & 0xffffff00;
    prefix = 24;
    ownAddress = nic.address;
  }

  const hostCount = 2 ** (32 - prefix) - 2;
  const ips = [];
  for (let host = 1; host <= hostCount; host += 1) {
    const ip = intToIp((network + host) >>> 0);
    if (ip !== ownAddress) ips.push(ip);
  }

  const results = await mapLimit(ips, DISCOVER_CONCURRENCY, (ip) =>
    pingHost(ip, DISCOVER_PING_TIMEOUT_MS),
  );
  const arp = parseArpTable(await readArpTable());

  const found = [];
  ips.forEach((ip, index) => {
    const online = results[index].online;
    const mac = arp.get(ip) || null;
    if (!online && !mac) return;
    found.push({ ip, mac, online, name: '' });
  });

  await mapLimit(found, 16, async (host) => {
    host.name = await reverseName(host.ip);
  });

  const existing = new Set(machines.map((machine) => machine.ip));
  return {
    subnet: `${intToIp(network)}/${prefix}`,
    scanned: ips.length,
    hosts: found
      .map((host) => ({ ...host, added: existing.has(host.ip) }))
      .sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip)),
  };
}

let discoveryPromise = null;

function discoverSubnet() {
  if (!discoveryPromise) {
    discoveryPromise = scanSubnet().finally(() => {
      discoveryPromise = null;
    });
  }
  return discoveryPromise;
}

/* ------------------------------------------------------------------ */
/* Wake-on-LAN                                                         */
/* ------------------------------------------------------------------ */

function buildMagicPacket(mac) {
  const macBytes = Buffer.from(mac.replace(/[^0-9a-fA-F]/g, ''), 'hex');
  const packet = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i += 1) macBytes.copy(packet, 6 + i * 6);
  return packet;
}

function sendUdp(payload, port, address) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      try { socket.close(); } catch { /* already closed */ }
      resolve(error ? { port, address, ok: false, error: error.message } : { port, address, ok: true });
    };

    socket.once('error', finish);
    socket.bind(() => {
      try { socket.setBroadcast(true); } catch { /* some stacks refuse; send still works */ }
      socket.send(payload, port, address, (err) => finish(err || null));
    });
    // Safety net so a stuck socket can never hang the request.
    setTimeout(() => finish(new Error('timeout')), 1500).unref?.();
  });
}

async function wakeMachine(machine) {
  const packet = buildMagicPacket(machine.mac);
  const addresses = [];
  const add = (addr) => {
    if (addr && IPV4_RE.test(addr) && !addresses.includes(addr)) addresses.push(addr);
  };

  add(machine.broadcast);
  add(directedBroadcastFor(machine.ip));
  add(DEFAULT_BROADCAST);

  // Several bursts: some NICs and switches drop the first broadcast, and a
  // repeated packet costs nothing.
  const results = [];
  for (let burst = 0; burst < WAKE_BURSTS; burst += 1) {
    if (burst > 0) await new Promise((r) => setTimeout(r, WAKE_BURST_GAP_MS));
    const round = await Promise.all(
      addresses.flatMap((address) => WAKE_PORTS.map((port) => sendUdp(packet, port, address))),
    );
    results.push(...round);
  }

  // Best-effort unicast straight at the host, for setups where broadcasts are
  // filtered but the ARP entry still exists. Never counted as the wake result.
  await Promise.all(WAKE_PORTS.map((port) => sendUdp(packet, port, machine.ip)));

  const sent = results.filter((r) => r.ok).length;
  console.log(
    `[wake] ${machine.name} (${machine.mac}) -> ${addresses.join(', ')} ` +
      `ports ${WAKE_PORTS.join(',')} x${WAKE_BURSTS} bursts: ${sent}/${results.length} sent`,
  );

  return {
    mac: machine.mac,
    sent,
    total: results.length,
    bursts: WAKE_BURSTS,
    ports: WAKE_PORTS,
    targets: addresses,
    results,
  };
}

/* ------------------------------------------------------------------ */
/* Power control (SSH)                                                 */
/* ------------------------------------------------------------------ */

const POWER_DEFAULTS = {
  linux: {
    off: 'sudo -n systemctl poweroff',
    reboot: 'sudo -n systemctl reboot',
    test: 'exit 0',
  },
  windows: {
    off: 'shutdown /s /t 0',
    reboot: 'shutdown /r /t 0',
    test: 'exit 0',
  },
};

const powerActions = new Map(); // machine id -> { running, lastAt }

function resolveKeyPath(keyPath) {
  const raw = String(keyPath || '').trim();
  if (!raw) return null;
  const resolved = path.resolve(DATA_DIR, raw);
  if (resolved === KEYS_DIR || !resolved.startsWith(KEYS_DIR + path.sep)) return null;
  return resolved;
}

function sshCommandFor(machine, action) {
  const defaults = POWER_DEFAULTS[machine.power?.os] || POWER_DEFAULTS.linux;
  const override = action === 'off' ? machine.power?.commandOff : machine.power?.commandReboot;
  return String(override || defaults[action] || '').trim();
}

function testCommandFor(machine) {
  return String(machine.power?.commandTest || '').trim() || POWER_DEFAULTS.linux.test;
}

function runSsh(machine, command, keyPathOverride = null) {
  const keyPath = keyPathOverride || resolveKeyPath(machine.power?.keyPath);
  if (!keyPath) {
    return Promise.reject(
      Object.assign(new Error('SSH key must be stored under data/keys. Generate a key first.'), {
        status: 400,
      }),
    );
  }

  const knownHosts = KNOWN_HOSTS_FILE.replace(/\\/g, '/');
  const args = [
    '-i', keyPath,
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=6',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile="${knownHosts}"`,
    '-p', String(machine.power.port || 22),
    `${machine.power.user}@${machine.ip}`,
    command,
  ];

  return new Promise((resolve) => {
    execFile('ssh', args, { timeout: POWER_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        error,
        exitCode: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        timedOut: Boolean(error && (error.killed || error.signal === 'SIGTERM')),
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
      });
    });
  });
}

const BENIGN_SSH = /connection to .* closed|closed by remote host|connection reset by peer|broken pipe|connection closed/i;

function sshFailure(result) {
  if (result.error?.code === 'ENOENT') {
    return 'SSH client not found. Install openssh-client in the container.';
  }

  const text = `${result.stderr}\n${result.stdout}`;
  if (/kex_exchange_identification|banner exchange/i.test(text)) {
    return 'SSH handshake failed. Check that sshd is running on the target port.';
  }
  if (/permission denied/i.test(text)) {
    return 'SSH authentication failed. Check the username and the authorized key.';
  }
  if (/host key verification failed/i.test(text)) {
    return 'SSH host key verification failed. Remove the old entry from data/known_hosts and retry.';
  }
  if (/connection refused/i.test(text)) {
    return 'SSH connection refused. Is sshd running on the target port?';
  }
  if (/connection timed out|timed out/i.test(text)) {
    return 'SSH connection timed out. Check the IP, port and firewall.';
  }
  if (/could not resolve hostname|no route to host|network is unreachable/i.test(text)) {
    return 'Target unreachable. Check the IP address and network.';
  }
  if (/identity file .* not accessible|no such identity|load key .* invalid format/i.test(text)) {
    return 'SSH key could not be read. Generate a new key.';
  }
  if (result.timedOut) return 'SSH timed out. The machine did not answer.';
  if (result.exitCode === 0) return null;
  // Shutting down drops the session; that is expected, not a failure.
  if (BENIGN_SSH.test(text)) return null;
  return result.stderr || `SSH exited with code ${result.exitCode}.`;
}

function runKeygen(args) {
  return new Promise((resolve, reject) => {
    execFile('ssh-keygen', args, { timeout: 15000, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || error.message).trim() || 'ssh-keygen failed'));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

async function ensurePowerKey(machine) {
  await fs.mkdir(KEYS_DIR, { recursive: true, mode: 0o700 });

  const relative = path.join('keys', `${machine.id}_ed25519`).replace(/\\/g, '/');
  const privatePath = path.join(DATA_DIR, relative);
  const publicPath = `${privatePath}.pub`;

  let hasPrivate = true;
  try {
    await fs.access(privatePath);
  } catch {
    hasPrivate = false;
  }

  if (hasPrivate) {
    try {
      const publicKey = await fs.readFile(publicPath, 'utf8');
      return { keyPath: relative, publicKey: publicKey.trim(), created: false };
    } catch {
      /* .pub is missing; derive it below */
    }

    try {
      const publicKey = await runKeygen(['-y', '-f', privatePath]);
      await fs.writeFile(publicPath, publicKey, { mode: 0o644 });
      return { keyPath: relative, publicKey: publicKey.trim(), created: false };
    } catch {
      throw Object.assign(
        new Error('The existing private key could not be read. Rotate or remove it before generating a new one.'),
        { status: 500 },
      );
    }
  }

  // A .pub without its private half is unusable; replace it.
  await fs.rm(publicPath, { force: true }).catch(() => {});

  const comment = `woldock@${String(machine.name || 'machine').replace(/[^A-Za-z0-9._-]+/g, '-')}`;
  await runKeygen(['-t', 'ed25519', '-f', privatePath, '-N', '', '-C', comment]);
  const publicKey = await fs.readFile(publicPath, 'utf8');
  return { keyPath: relative, publicKey: publicKey.trim(), created: true };
}

function isManagedKeyPath(machine, keyPath) {
  return Boolean(keyPath) && path.basename(keyPath).startsWith(`${machine.id}_ed25519`);
}

async function removeManagedKeyFiles(machineId) {
  try {
    const entries = await fs.readdir(KEYS_DIR);
    await Promise.all(
      entries
        .filter((name) => name.startsWith(`${machineId}_ed25519`))
        .map((name) => fs.rm(path.join(KEYS_DIR, name), { force: true })),
    );
  } catch {
    /* no key directory */
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function linuxAddKeyCommand(publicKey) {
  const key = shellQuote(publicKey);
  return [
    'umask 077',
    'mkdir -p "$HOME/.ssh"',
    'chmod 700 "$HOME/.ssh"',
    'touch "$HOME/.ssh/authorized_keys"',
    'chmod 600 "$HOME/.ssh/authorized_keys"',
    `grep -qxF ${key} "$HOME/.ssh/authorized_keys" || printf '%s\\n' ${key} >> "$HOME/.ssh/authorized_keys"`,
  ].join('; ');
}

function linuxRemoveKeyCommand(publicKey) {
  const key = shellQuote(publicKey);
  return `tmp="$HOME/.ssh/authorized_keys.woldock"; grep -vxF ${key} "$HOME/.ssh/authorized_keys" > "$tmp" || true; mv "$tmp" "$HOME/.ssh/authorized_keys"; chmod 600 "$HOME/.ssh/authorized_keys"`;
}

function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function windowsAddKeyCommand(publicKey) {
  const key = String(publicKey).replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$p = Join-Path $env:ProgramData 'ssh\\administrators_authorized_keys'",
    '$lines = @(Get-Content -Path $p -ErrorAction SilentlyContinue)',
    `if ($lines -notcontains '${key}') { $lines += '${key}'; Set-Content -Path $p -Value $lines -Encoding ASCII }`,
  ].join('; ');
  return `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShell(script)}`;
}

function windowsRemoveKeyCommand(publicKey) {
  const key = String(publicKey).replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$p = Join-Path $env:ProgramData 'ssh\\administrators_authorized_keys'",
    `$lines = @(Get-Content -Path $p -ErrorAction SilentlyContinue | Where-Object { $_ -ne '${key}' })`,
    'Set-Content -Path $p -Value $lines -Encoding ASCII',
  ].join('; ');
  return `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShell(script)}`;
}

function addKeyCommand(machine, publicKey) {
  return machine.power.os === 'windows'
    ? windowsAddKeyCommand(publicKey)
    : linuxAddKeyCommand(publicKey);
}

function removeKeyCommand(machine, publicKey) {
  return machine.power.os === 'windows'
    ? windowsRemoveKeyCommand(publicKey)
    : linuxRemoveKeyCommand(publicKey);
}

async function readPublicKey(keyPath) {
  try {
    return (await fs.readFile(`${keyPath}.pub`, 'utf8')).trim();
  } catch {
    return '';
  }
}

function keyComment(machine) {
  return `woldock@${String(machine.name || 'machine').replace(/[^A-Za-z0-9._-]+/g, '-')}`;
}

async function rotatePowerKey(machine, user) {
  if (!machine.power?.enabled) {
    throw Object.assign(new Error('Enable power control before rotating the key.'), { status: 409 });
  }

  const oldKeyPath = resolveKeyPath(machine.power.keyPath);
  if (!oldKeyPath || !isManagedKeyPath(machine, oldKeyPath)) {
    throw Object.assign(new Error('Only keys generated for this machine can be rotated.'), {
      status: 409,
    });
  }

  const oldPublicKey = await readPublicKey(oldKeyPath);
  if (!oldPublicKey) {
    throw Object.assign(new Error('The current public key is missing. Generate a key instead.'), {
      status: 409,
    });
  }

  await fs.mkdir(KEYS_DIR, { recursive: true, mode: 0o700 });

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
  const relative = path.posix.join('keys', `${machine.id}_ed25519_${stamp}`);
  const newKeyPath = path.join(DATA_DIR, relative);

  const cleanupNew = async () => {
    await fs.rm(newKeyPath, { force: true }).catch(() => {});
    await fs.rm(`${newKeyPath}.pub`, { force: true }).catch(() => {});
  };

  await runKeygen(['-t', 'ed25519', '-f', newKeyPath, '-N', '', '-C', keyComment(machine)]);
  const newPublicKey = await readPublicKey(newKeyPath);
  if (!newPublicKey) {
    await cleanupNew();
    throw Object.assign(new Error('Failed to read the new public key.'), { status: 500 });
  }

  const target = { ...machine, power: { ...machine.power, keyPath: relative } };

  // 1. Add the new key with the old key.
  const add = await runSsh(machine, addKeyCommand(machine, newPublicKey), oldKeyPath);
  const addFailure = sshFailure(add);
  if (addFailure) {
    await cleanupNew();
    throw Object.assign(
      new Error(`Could not install the new key (the old key was kept): ${addFailure}`),
      { status: 502 },
    );
  }

  // 2. Verify the new key before removing the old one.
  const verify = await runSsh(target, testCommandFor(machine), newKeyPath);
  const verifyFailure = sshFailure(verify);
  if (verifyFailure) {
    await runSsh(machine, removeKeyCommand(machine, newPublicKey), oldKeyPath);
    await cleanupNew();
    throw Object.assign(
      new Error(
        `The new key was added but failed to authenticate: ${verifyFailure}. The old key is unchanged.`,
      ),
      { status: 502 },
    );
  }

  // 3. Remove the old key with the new one.
  const remove = await runSsh(target, removeKeyCommand(machine, oldPublicKey), newKeyPath);
  const removeFailure = sshFailure(remove);

  machine.power.keyPath = relative;
  machine.updatedAt = new Date().toISOString();

  let warning = '';
  if (removeFailure) {
    warning = `The new key works, but the old key could not be removed from the target: ${removeFailure}`;
  } else {
    await fs.rm(oldKeyPath, { force: true }).catch(() => {});
    await fs.rm(`${oldKeyPath}.pub`, { force: true }).catch(() => {});
  }

  await saveMachines();
  await appendActionLog({
    machineId: machine.id,
    machine: machine.name,
    action: 'rotate-key',
    user: user || 'unknown',
    result: removeFailure ? 'partial' : 'ok',
    error: removeFailure || undefined,
  });

  return {
    keyPath: relative,
    publicKey: newPublicKey,
    created: true,
    installed: true,
    warning,
  };
}

function beginPowerAction(id) {
  const now = Date.now();
  const current = powerActions.get(id) || { running: false, lastAt: 0 };

  if (current.running) {
    return { error: 'A power action is already running for this machine.', status: 429 };
  }

  const wait = POWER_COOLDOWN_MS - (now - current.lastAt);
  if (wait > 0) {
    return { error: `Wait ${Math.ceil(wait / 1000)}s before trying again.`, status: 429 };
  }

  current.running = true;
  powerActions.set(id, current);
  return { current };
}

function endPowerAction(id, current) {
  current.running = false;
  current.lastAt = Date.now();
  powerActions.set(id, current);
}

async function appendActionLog(entry) {
  try {
    await fs.appendFile(
      ACTIONS_LOG,
      `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
      { mode: 0o600 },
    );
  } catch (error) {
    console.warn('[power] could not write action log:', error.message);
  }
}

function normalizePower(input) {
  const errors = [];
  const raw = input && typeof input === 'object' ? input : {};
  const enabled = Boolean(raw.enabled);
  const os = raw.os === 'windows' ? 'windows' : 'linux';
  const user = String(raw.user || '').trim();
  const port = Number(raw.port) || 22;
  const keyPath = String(raw.keyPath || '').trim().replace(/\\/g, '/');

  const commands = {
    commandOff: String(raw.commandOff || '').trim(),
    commandReboot: String(raw.commandReboot || '').trim(),
    commandTest: String(raw.commandTest || '').trim(),
  };

  if (enabled) {
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(user)) {
      errors.push('Power control needs a valid SSH username.');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push('SSH port must be between 1 and 65535.');
    }
    if (!keyPath) {
      errors.push('Generate an SSH key for power control.');
    } else if (!resolveKeyPath(keyPath)) {
      errors.push('SSH keys must be stored under data/keys.');
    }
  }

  for (const [field, value] of Object.entries(commands)) {
    if (value.length > 300) errors.push(`${field} must be 300 characters or fewer.`);
    if (/[\r\n]/.test(value)) errors.push(`${field} must be a single line.`);
  }

  return {
    errors,
    value: { enabled, os, user, port, keyPath, ...commands },
  };
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

function normalizeHttpUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function validateMachineInput(body, existingId = null) {
  const errors = [];
  const ip = String(body.ip || '').trim();
  const mac = normalizeMac(body.mac);
  const broadcast = String(body.broadcast || '').trim() || DEFAULT_BROADCAST;
  const notes = String(body.notes || '').trim().slice(0, 500);
  const favorite = Boolean(body.favorite);
  let name = String(body.name || '').trim();
  let url = String(body.url || '').trim();

  if (!IPV4_RE.test(ip)) errors.push('Enter a valid IPv4 address, e.g. 192.168.1.50');
  if (!mac) errors.push('Enter a valid MAC address, e.g. AA:BB:CC:DD:EE:FF');
  if (!IPV4_RE.test(broadcast)) errors.push('Broadcast address must be a valid IPv4 address');
  if (name.length > 60) errors.push('Name must be 60 characters or fewer');
  if (!name) name = ip || 'Unnamed machine';

  if (url) {
    const normalized = normalizeHttpUrl(url);
    if (!normalized) errors.push('Web URL must start with http:// or https://');
    else url = normalized;
  }

  const duplicate = machines.find((m) => m.ip === ip && m.id !== existingId);
  if (duplicate && !errors.length) errors.push(`${ip} is already added as "${duplicate.name}"`);

  const power = normalizePower(body.power);
  errors.push(...power.errors);

  if (errors.length) {
    return { errors };
  }
  return { value: { name, ip, mac, broadcast, notes, url, favorite, power: power.value } };
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method || 'GET';

  // GET /api/health — public, for probes and uptime checks.
  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, name: 'WoLDock', version: VERSION });
  }

  // GET /api/auth/status
  if (pathname === '/api/auth/status' && method === 'GET') {
    const session = auth?.authenticate(req) || null;
    return sendJson(res, 200, {
      mode: AUTH_MODE,
      authenticated: Boolean(session),
      user: session?.user ?? null,
      needsSetup: Boolean(auth?.needsSetup),
    });
  }

  // POST /api/auth/login
  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const session = await auth.login({
        username: body.username,
        password: body.password,
        remember: Boolean(body.remember),
        ip: auth.clientIp(req),
      });
      setSessionCookie(req, res, session);
      return sendJson(res, 200, {
        ok: true,
        user: session.user,
        expiresAt: new Date(session.expiresAt).toISOString(),
      });
    } catch (error) {
      if (error instanceof AuthError) return sendAuthError(res, error);
      throw error;
    }
  }

  // POST /api/auth/setup — first-run account creation.
  if (pathname === '/api/auth/setup' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const session = await auth.setup({
        code: body.code,
        username: body.username,
        password: body.password,
        ip: auth.clientIp(req),
      });
      setSessionCookie(req, res, session);
      return sendJson(res, 200, { ok: true, user: session.user });
    } catch (error) {
      if (error instanceof AuthError) return sendAuthError(res, error);
      throw error;
    }
  }

  // POST /api/auth/logout
  if (pathname === '/api/auth/logout' && method === 'POST') {
    auth?.logout(req);
    clearSessionCookie(req, res);
    return sendJson(res, 200, { ok: true });
  }

  // POST /api/auth/password — change the admin password.
  if (pathname === '/api/auth/password' && method === 'POST') {
    if (!req.auth) return sendJson(res, 401, { error: 'Authentication required' });
    const body = await readJsonBody(req);
    try {
      const session = await auth.changePassword({
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
        ip: auth.clientIp(req),
      });
      setSessionCookie(req, res, session);
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error instanceof AuthError) return sendAuthError(res, error);
      throw error;
    }
  }

  // API tokens for scripts and cron jobs.
  if (pathname === '/api/tokens' && method === 'GET') {
    return sendJson(res, 200, { tokens: auth.listTokens() });
  }

  if (pathname === '/api/tokens' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const created = await auth.createToken(body.name, { expiresInDays: body.expiresInDays });
      return sendJson(res, 201, created);
    } catch (error) {
      if (error instanceof AuthError) return sendAuthError(res, error);
      throw error;
    }
  }

  const tokenRoute = /^\/api\/tokens\/([0-9a-f-]{36})$/i.exec(pathname);
  if (tokenRoute && method === 'DELETE') {
    const removed = await auth.revokeToken(tokenRoute[1]);
    if (!removed) return sendJson(res, 404, { error: 'Token not found' });
    return sendJson(res, 200, { ok: true });
  }

  // GET /api/machines
  if (pathname === '/api/machines' && method === 'GET') {
    return sendJson(res, 200, { machines });
  }

  // POST /api/machines
  if (pathname === '/api/machines' && method === 'POST') {
    const body = await readJsonBody(req);
    const { errors, value } = validateMachineInput(body);
    if (errors) return sendJson(res, 400, { error: errors[0], errors });

    const now = new Date().toISOString();
    const machine = { id: crypto.randomUUID(), ...value, createdAt: now, updatedAt: now };
    machines.push(machine);
    await saveMachines();
    statusCache = { at: 0, data: null };
    return sendJson(res, 201, { machine });
  }

  // POST /api/wake-all
  if (pathname === '/api/wake-all' && method === 'POST') {
    if (!machines.length) return sendJson(res, 400, { error: 'No machines have been added yet' });
    const results = await mapLimit(machines, 6, async (machine) => ({
      id: machine.id,
      name: machine.name,
      ...(await wakeMachine(machine)),
    }));
    return sendJson(res, 200, { results, woken: results.filter((r) => r.sent > 0).length });
  }

  // GET /api/network
  if (pathname === '/api/network' && method === 'GET') {
    const primary = await primaryIPv4();
    const interfaces = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const nic of list || []) {
        if (nic.family !== 'IPv4' || nic.internal) continue;
        interfaces.push({
          name,
          address: nic.address,
          netmask: nic.netmask,
          broadcast: intToIp(((ipToInt(nic.address) & ipToInt(nic.netmask)) | (~ipToInt(nic.netmask) >>> 0)) >>> 0),
          primary: Boolean(primary && primary.name === name && primary.address === nic.address),
        });
      }
    }
    return sendJson(res, 200, {
      hostname: os.hostname(),
      platform: process.platform,
      interfaces,
      defaultBroadcast: DEFAULT_BROADCAST,
    });
  }

  // GET /api/detect?ip=...
  if (pathname === '/api/detect' && method === 'GET') {
    const ip = String(url.searchParams.get('ip') || '').trim();
    if (!IPV4_RE.test(ip)) return sendJson(res, 400, { error: 'Enter a valid IPv4 address first' });
    const mac = await detectMac(ip);
    if (!mac) {
      return sendJson(res, 404, {
        error: 'No MAC address found for that IP. Make sure the machine is on and shares this network, or type the MAC manually.',
      });
    }
    return sendJson(res, 200, { ip, mac });
  }

  // GET /api/discover
  if (pathname === '/api/discover' && method === 'GET') {
    const result = await discoverSubnet();
    return sendJson(res, 200, result);
  }

  // GET /api/status
  if (pathname === '/api/status' && method === 'GET') {
    const force = url.searchParams.get('force') === '1';
    const data = await collectStatus(force);
    return sendJson(res, 200, { checkedAt: new Date().toISOString(), status: data });
  }

  // /api/machines/:id, /wake, /power, /power/test, /power/key
  const machineRoute = /^\/api\/machines\/([0-9a-f-]{36})(\/wake|\/power|\/power\/test|\/power\/key|\/power\/key\/rotate)?$/i.exec(pathname);
  if (machineRoute) {
    const id = machineRoute[1];
    const action = machineRoute[2];
    const machine = machines.find((m) => m.id === id);
    if (!machine) return sendJson(res, 404, { error: 'Machine not found' });

    if (action === '/wake' && method === 'POST') {
      const result = await wakeMachine(machine);
      if (!result.sent) {
        return sendJson(res, 502, {
          error: `Could not send the magic packet. ${result.results[0]?.error || ''}`.trim(),
          result,
        });
      }
      return sendJson(res, 200, { ok: true, machine, ...result });
    }

    if (action === '/power' && method === 'POST') {
      const body = await readJsonBody(req);
      const powerAction = String(body.action || '').toLowerCase();
      if (!['off', 'reboot'].includes(powerAction)) {
        return sendJson(res, 400, { error: 'Action must be "off" or "reboot".' });
      }
      if (!machine.power?.enabled) {
        return sendJson(res, 409, { error: 'Power control is not configured for this machine.' });
      }
      if (!resolveKeyPath(machine.power.keyPath)) {
        return sendJson(res, 400, { error: 'Generate an SSH key for this machine first.' });
      }

      const lock = beginPowerAction(machine.id);
      if (lock.error) return sendJson(res, lock.status || 429, { error: lock.error });

      try {
        const result = await runSsh(machine, sshCommandFor(machine, powerAction));
        const failure = sshFailure(result);
        const entry = {
          machineId: machine.id,
          machine: machine.name,
          action: powerAction,
          user: req.auth?.user || 'unknown',
          method: req.auth?.method || 'session',
        };

        if (failure) {
          await appendActionLog({ ...entry, result: 'failed', error: failure });
          return sendJson(res, 502, { error: failure });
        }

        await appendActionLog({ ...entry, result: 'sent', exitCode: result.exitCode });
        console.log(
          `[power] ${machine.name}: ${powerAction} via ${machine.power.user}@${machine.ip}`,
        );
        return sendJson(res, 200, {
          ok: true,
          action: powerAction,
          exitCode: result.exitCode,
          output: result.stdout || result.stderr || '',
        });
      } finally {
        endPowerAction(machine.id, lock.current);
      }
    }

    if (action === '/power/test' && method === 'POST') {
      const body = await readJsonBody(req);
      const override = body.power && typeof body.power === 'object' ? body.power : {};
      const merged = normalizePower({ ...(machine.power || {}), ...override });

      if (merged.errors.length) {
        return sendJson(res, 400, { error: merged.errors[0], errors: merged.errors });
      }
      if (!merged.value.enabled) {
        return sendJson(res, 409, { error: 'Power control is not configured for this machine.' });
      }

      const candidate = { ...machine, power: merged.value };
      try {
        const result = await runSsh(candidate, testCommandFor(candidate));
        const failure = sshFailure(result);
        if (failure) return sendJson(res, 502, { error: failure });
        return sendJson(res, 200, { ok: true, output: result.stdout || 'ok' });
      } catch (error) {
        return sendJson(res, error.status || 500, { error: error.message });
      }
    }

    if (action === '/power/key' && method === 'POST') {
      try {
        const key = await ensurePowerKey(machine);
        if (!machine.power) machine.power = normalizePower({}).value;
        machine.power.keyPath = key.keyPath;
        machine.updatedAt = new Date().toISOString();
        await saveMachines();
        return sendJson(res, 200, key);
      } catch (error) {
        return sendJson(res, error.status || 500, { error: error.message });
      }
    }

    if (action === '/power/key/rotate' && method === 'POST') {
      try {
        const result = await rotatePowerKey(machine, req.auth?.user);
        return sendJson(res, 200, result);
      } catch (error) {
        await appendActionLog({
          machineId: machine.id,
          machine: machine.name,
          action: 'rotate-key',
          user: req.auth?.user || 'unknown',
          result: 'failed',
          error: error.message,
        });
        return sendJson(res, error.status || 500, { error: error.message });
      }
    }

    if (!action && method === 'PATCH') {
      const body = await readJsonBody(req);
      const { errors, value } = validateMachineInput({ ...machine, ...body }, id);
      if (errors) return sendJson(res, 400, { error: errors[0], errors });

      Object.assign(machine, value, { updatedAt: new Date().toISOString() });
      await saveMachines();
      statusCache = { at: 0, data: null };
      return sendJson(res, 200, { machine });
    }

    if (!action && method === 'PUT') {
      const body = await readJsonBody(req);
      const { errors, value } = validateMachineInput(body, id);
      if (errors) return sendJson(res, 400, { error: errors[0], errors });

      Object.assign(machine, value, { updatedAt: new Date().toISOString() });
      await saveMachines();
      statusCache = { at: 0, data: null };
      return sendJson(res, 200, { machine });
    }

    if (!action && method === 'DELETE') {
      machines = machines.filter((m) => m.id !== id);
      powerActions.delete(id);
      await removeManagedKeyFiles(id);
      await saveMachines();
      statusCache = { at: 0, data: null };
      return sendJson(res, 200, { ok: true, id });
    }

    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  return sendJson(res, 404, { error: 'Unknown API endpoint' });
}

/* ------------------------------------------------------------------ */
/* Static files                                                        */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.sh': 'text/plain; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
};

async function serveStatic(req, res, url) {
  const pathname = url.pathname;
  const requested =
    pathname === '/' ? '/index.html' : pathname === '/login' ? '/login.html' : decodeURIComponent(pathname);
  const resolved = path.resolve(PUBLIC_DIR, `.${requested}`);

  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }

  try {
    const data = await fs.readFile(resolved);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(resolved).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': path.basename(resolved) === 'login.html' ? 'no-store' : 'no-cache',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  applySecurityHeaders(req, res);
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const { pathname } = url;

    // SameSite=Strict is the primary CSRF guard; reject mismatched Origins too.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin) {
        let originHost = null;
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = null;
        }
        if (!originHost || originHost !== req.headers.host) {
          return sendJson(res, 403, { error: 'Cross-origin request blocked' });
        }
      }
    }

    if (auth?.requiresAuth) {
      const session = auth.authenticate(req);
      if (session) req.auth = session;
      if (!session && !auth.isPublicPath(pathname)) {
        if (pathname.startsWith('/api/')) {
          return sendJson(res, 401, { error: 'Authentication required' });
        }
        const next = encodeURIComponent(pathname + url.search);
        return redirect(res, `/login?next=${next}`);
      }
    }

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      await serveStatic(req, res, url);
    }
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[http]', err);
    if (!res.headersSent) sendJson(res, status, { error: err.message || 'Internal server error' });
    else res.end();
  } finally {
    if (process.env.LOG_REQUESTS === '1') {
      console.log(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - started}ms`);
    }
  }
});

function authLabel() {
  if (AUTH_MODE === 'none') return 'disabled (local only)';
  if (AUTH_MODE === 'proxy') return `proxy header ${PROXY_AUTH_HEADER}`;
  return auth?.needsSetup ? 'setup required' : 'password login';
}

async function main() {
  await loadMachines();

  // Only create the file when it does not exist yet — never overwrite a file we
  // failed to parse, or a recoverable mistake becomes data loss.
  try {
    await fs.access(DATA_FILE);
  } catch {
    await saveMachines();
  }

  auth = new Auth({
    dataDir: DATA_DIR,
    mode: AUTH_MODE,
    trustProxy: TRUST_PROXY,
    proxyHeader: PROXY_AUTH_HEADER,
    trustedProxies: TRUSTED_PROXIES,
    rememberTtlMs: REMEMBER_DAYS * 24 * 60 * 60 * 1000,
  });
  await auth.load();
  auth.watchDataFiles();

  server.listen(PORT, HOST, () => {
    const addresses = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const nic of list || []) {
        if (nic.family === 'IPv4' && !nic.internal) addresses.push(nic.address);
      }
    }
    console.log('');
    console.log('  WoLDock');
    console.log(`  Local:    http://localhost:${PORT}`);
    for (const address of addresses) console.log(`  Network:  http://${address}:${PORT}`);
    console.log(`  Machines: ${machines.length} saved in data/machines.json`);
    console.log(`  Auth:     ${authLabel()}`);

    if (AUTH_MODE === 'none' && !LOOPBACK_HOSTS.has(HOST)) {
      console.log('');
      console.log('  ! AUTH_MODE=none on a network interface: anyone who can reach');
      console.log('    this port can view and control the dashboard.');
    }

    if (auth.needsSetup) {
      console.log('');
      console.log('  First run: open the dashboard and create an admin account.');
      console.log(`  Setup code: ${auth.setupCode}`);
      console.log('  (The code changes when the server restarts.)');
    }

    console.log('');
    console.log('  Press Ctrl+C to stop.');
    console.log('');
  });
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

function ask(question) {
  const readline = require('node:readline/promises');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return rl.question(question).finally(() => rl.close());
}

function askHidden(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
    };

    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          process.exit(1);
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };

    stdin.on('data', onData);
  });
}

async function createCliAuth() {
  const instance = new Auth({
    dataDir: DATA_DIR,
    mode: 'password',
    rememberTtlMs: REMEMBER_DAYS * 24 * 60 * 60 * 1000,
  });
  await instance.load();
  return instance;
}

async function cliSetPassword() {
  const cli = await createCliAuth();
  const fallbackUser = cli.credentials?.user || process.env.WOLDOCK_USER || 'admin';

  const enteredUser = process.env.WOLDOCK_USER || (await ask(`Username [${fallbackUser}]: `)).trim();
  const username = enteredUser || fallbackUser;

  let password = process.env.WOLDOCK_PASSWORD || (await askHidden('New password: '));
  if (!process.env.WOLDOCK_PASSWORD) {
    const confirm = await askHidden('Confirm password: ');
    if (password !== confirm) {
      console.error('\n  Passwords do not match. Nothing changed.');
      process.exitCode = 1;
      return;
    }
  }

  await cli.setCredentials(username, password);
  console.log(`\n  Password set for "${username}". All sessions were invalidated.`);
}

async function cliAddToken(name, expiresInDays) {
  const cli = await createCliAuth();
  const created = await cli.createToken(name || 'cli token', { expiresInDays });
  console.log('');
  console.log(`  Token "${created.meta.name}" created. Copy it now, it is not shown again:`);
  console.log('');
  console.log(`    ${created.token}`);
  console.log('');
  console.log(`  Expires: ${created.meta.expiresAt ? created.meta.expiresAt.slice(0, 10) : 'never'}`);
  console.log('  Send it as: Authorization: Bearer <token>');
}

async function cliListTokens() {
  const cli = await createCliAuth();
  const tokens = cli.listTokens();
  if (!tokens.length) {
    console.log('\n  No API tokens. Create one with --add-token "name".');
    return;
  }
  console.log('');
  for (const token of tokens) {
    console.log(`  ${token.prefix}…  ${token.name}`);
    console.log(
      `    id: ${token.id}  created: ${token.createdAt.slice(0, 10)}  ` +
        `last used: ${token.lastUsedAt ? token.lastUsedAt.slice(0, 10) : 'never'}  ` +
        `expires: ${token.expiresAt ? token.expiresAt.slice(0, 10) : 'never'}`,
    );
  }
  console.log('');
}

function printHelp() {
  console.log(`
  WoLDock

  Usage:
    node server.js                     start the dashboard
    node server.js --set-password      set or reset the admin password
    node server.js --add-token [name]  create an API token (printed once)
        --expires-days N               give the token a lifetime (1-3650 days)
    node server.js --list-tokens       list API tokens

  Environment:
    PORT=4321                HTTP port
    HOST=0.0.0.0             bind address (127.0.0.1 for local only)
    AUTH_MODE=password       password | proxy | none
    WOLDOCK_USER=admin       admin username for setup/provisioning
    WOLDOCK_PASSWORD=...     non-interactive password provisioning
    WOLDOCK_SETUP_CODE=...   pin the first-run setup code
    SESSION_DAYS=30          "remember me" lifetime
    TRUST_PROXY=1            trust X-Forwarded-* from a reverse proxy
    TRUSTED_PROXIES=127.0.0.1,::1
    PROXY_AUTH_HEADER=x-auth-request-user
    WOL_PORTS=9,7            Wake-on-LAN UDP ports
    DISCOVERY_CIDR=192.168.1.0/24   override the subnet that discovery scans
    DISCOVERY_INTERFACE=eth0        pick the interface discovery uses
    LOG_REQUESTS=1           log every request
`);
}

function argValue(argv, flag) {
  const inline = argv.find((arg) => arg.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1);

  const index = argv.indexOf(flag);
  if (index < 0) return null;
  const next = argv[index + 1];
  return next && !next.startsWith('--') ? next : '';
}

async function shutdown(signal) {
  console.log(`\n  ${signal} received, saving...`);
  await auth?.flush();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Start with: PORT=8080 node server.js`);
    process.exit(1);
  }
  throw err;
});

async function run() {
  const argv = process.argv.slice(2);

  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return;
  }
  if (argv.includes('--set-password')) {
    await cliSetPassword();
    return;
  }
  if (argv.some((arg) => arg === '--add-token' || arg.startsWith('--add-token='))) {
    const expires = argValue(argv, '--expires-days');
    await cliAddToken(
      argValue(argv, '--add-token') || 'cli token',
      expires === null || expires === '' ? undefined : Number(expires),
    );
    return;
  }
  if (argv.includes('--list-tokens')) {
    await cliListTokens();
    return;
  }

  await main();
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
