'use strict';

/* ------------------------------------------------------------------
   WoLDock — login / first-run setup
   ------------------------------------------------------------------ */

const params = new URLSearchParams(window.location.search);
const requestedNext = params.get('next') || '/';
// Only follow same-site absolute paths.
const next = requestedNext.startsWith('/') && !requestedNext.startsWith('//') ? requestedNext : '/';

const els = {
  title: document.getElementById('auth-title'),
  sub: document.getElementById('auth-sub'),
  loading: document.getElementById('auth-loading'),
  loginForm: document.getElementById('login-form'),
  loginUser: document.getElementById('login-user'),
  loginPass: document.getElementById('login-pass'),
  loginRemember: document.getElementById('login-remember'),
  loginError: document.getElementById('login-error'),
  setupForm: document.getElementById('setup-form'),
  setupCode: document.getElementById('setup-code'),
  setupUser: document.getElementById('setup-user'),
  setupPass: document.getElementById('setup-pass'),
  setupConfirm: document.getElementById('setup-confirm'),
  setupError: document.getElementById('setup-error'),
};

function showError(element, message) {
  element.textContent = message;
  element.hidden = false;
}

function clearError(element) {
  element.textContent = '';
  element.hidden = true;
}

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    /* no JSON body */
  }

  if (!response.ok) {
    const error = new Error(payload?.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function showLogin() {
  els.loading.hidden = true;
  els.title.textContent = 'Sign in';
  els.sub.textContent = 'Enter your admin password to continue.';
  els.setupForm.hidden = true;
  els.loginForm.hidden = false;
  els.loginUser.focus();
}

function showSetup() {
  els.loading.hidden = true;
  els.title.textContent = 'Create admin account';
  els.sub.textContent = 'This instance is not configured yet.';
  els.loginForm.hidden = true;
  els.setupForm.hidden = false;
  els.setupCode.focus();
}

async function init() {
  fetch('/api/health')
    .then((response) => response.json())
    .then((health) => {
      const version = document.getElementById('login-version');
      if (version && health.version) version.textContent = `v${health.version}`;
    })
    .catch(() => {});

  try {
    const response = await fetch('/api/auth/status', { headers: { Accept: 'application/json' } });
    const status = await response.json();

    if (status.authenticated) {
      window.location.replace(next);
      return;
    }
    if (status.needsSetup) showSetup();
    else showLogin();
  } catch {
    els.loading.textContent = 'Cannot reach the server. Check that WoLDock is running, then reload.';
  }
}

els.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError(els.loginError);

  if (!els.loginUser.value.trim() || !els.loginPass.value) {
    showError(els.loginError, 'Enter your username and password.');
    return;
  }

  const button = els.loginForm.querySelector('button[type="submit"]');
  button.disabled = true;
  button.textContent = 'Signing in…';

  try {
    await post('/api/auth/login', {
      username: els.loginUser.value.trim(),
      password: els.loginPass.value,
      remember: els.loginRemember.checked,
    });
    window.location.replace(next);
  } catch (error) {
    showError(els.loginError, error.message);
    if (error.status === 409) window.location.reload();
    button.disabled = false;
    button.textContent = 'Sign in';
    els.loginPass.focus();
    els.loginPass.select();
  }
});

els.setupForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError(els.setupError);

  if (!els.setupCode.value.trim()) {
    showError(els.setupError, 'Enter the setup code from the server console.');
    return;
  }
  if (els.setupPass.value.length < 8) {
    showError(els.setupError, 'Password must be at least 8 characters.');
    return;
  }
  if (els.setupPass.value !== els.setupConfirm.value) {
    showError(els.setupError, 'Passwords do not match.');
    return;
  }

  const button = els.setupForm.querySelector('button[type="submit"]');
  button.disabled = true;
  button.textContent = 'Creating account…';

  try {
    await post('/api/auth/setup', {
      code: els.setupCode.value.trim(),
      username: els.setupUser.value.trim() || 'admin',
      password: els.setupPass.value,
    });
    window.location.replace(next);
  } catch (error) {
    showError(els.setupError, error.message);
    button.disabled = false;
    button.textContent = 'Create admin account';
    if (error.status === 409) window.location.reload();
  }
});

init();
