'use strict';

/* ------------------------------------------------------------------
   WoLDock — frontend
   ------------------------------------------------------------------ */

const API = {
  machines: '/api/machines',
  status: '/api/status',
  network: '/api/network',
  discover: '/api/discover',
  detect: (ip) => `/api/detect?ip=${encodeURIComponent(ip)}`,
  wake: (id) => `/api/machines/${id}/wake`,
  wakeAll: '/api/wake-all',
};

const WAKE_WINDOW_MS = 180000;
const POWER_WINDOW_MS = 180000;
// Both setup scripts create this account; it is only a default, not a limit.
const DEFAULT_POWER_USER = 'woldock';
const POLL_INTERVAL_MS = 12000;
const WAKE_POLL_INTERVAL_MS = 5000;
const POWER_POLL_INTERVAL_MS = 5000;

const state = {
  machines: [],
  status: {},
  waking: new Map(), // id -> timestamp when we stop waiting
  powering: new Map(), // id -> { until, mode, sawOffline }
  sending: new Set(), // ids with an in-flight wake request
  filter: '',
  lastChecked: null,
  reachedServer: true,
  primaryAddress: null,
  setupPublicKey: null,
  setupTab: 'linux',
};

const els = {
  grid: document.getElementById('grid'),
  empty: document.getElementById('empty-state'),
  noResults: document.getElementById('no-results'),
  template: document.getElementById('card-template'),
  statOnline: document.getElementById('stat-online'),
  statOffline: document.getElementById('stat-offline'),
  statTotal: document.getElementById('stat-total'),
  lastChecked: document.getElementById('last-checked'),
  footerStatus: document.getElementById('footer-status'),
  appVersion: document.getElementById('app-version'),
  filterCount: document.getElementById('filter-count'),
  search: document.getElementById('search-input'),
  addBtn: document.getElementById('add-btn'),
  emptyAddBtn: document.getElementById('empty-add-btn'),
  logoutBtn: document.getElementById('logout-btn'),
  accountBtn: document.getElementById('account-btn'),
  accountDialog: document.getElementById('account-dialog'),
  accountUser: document.getElementById('account-user'),
  passwordForm: document.getElementById('password-form'),
  pwCurrent: document.getElementById('pw-current'),
  pwNew: document.getElementById('pw-new'),
  pwConfirm: document.getElementById('pw-confirm'),
  pwError: document.getElementById('pw-error'),
  pwSave: document.getElementById('pw-save'),
  discoverBtn: document.getElementById('discover-btn'),
  discoverDialog: document.getElementById('discover-dialog'),
  discoverList: document.getElementById('discover-list'),
  discoverSub: document.getElementById('discover-sub'),
  rescanBtn: document.getElementById('rescan-btn'),
  refreshBtn: document.getElementById('refresh-btn'),
  wakeAllBtn: document.getElementById('wake-all-btn'),
  dialog: document.getElementById('machine-dialog'),
  form: document.getElementById('machine-form'),
  dialogTitle: document.getElementById('dialog-title'),
  dialogSub: document.getElementById('dialog-sub'),
  formError: document.getElementById('form-error'),
  formNotice: document.getElementById('form-notice'),
  saveBtn: document.getElementById('save-btn'),
  detectBtn: document.getElementById('detect-btn'),
  confirm: document.getElementById('confirm-dialog'),
  confirmText: document.getElementById('confirm-text'),
  confirmDeleteBtn: document.getElementById('confirm-delete-btn'),
  powerDialog: document.getElementById('power-dialog'),
  powerDialogTitle: document.getElementById('power-dialog-title'),
  powerDialogSub: document.getElementById('power-dialog-sub'),
  powerError: document.getElementById('power-error'),
  powerOffBtn: document.getElementById('power-off-btn'),
  powerRestartBtn: document.getElementById('power-restart-btn'),
  powerDetails: document.getElementById('power-details'),
  powerEnabled: document.getElementById('f-power-enabled'),
  powerFields: document.getElementById('power-fields'),
  powerOs: document.getElementById('f-power-os'),
  powerUser: document.getElementById('f-power-user'),
  powerPort: document.getElementById('f-power-port'),
  powerKey: document.getElementById('f-power-key'),
  generatePowerKeyBtn: document.getElementById('generate-power-key'),
  rotatePowerKeyBtn: document.getElementById('rotate-power-key'),
  rotateDialog: document.getElementById('rotate-dialog'),
  rotateError: document.getElementById('rotate-error'),
  rotateConfirmBtn: document.getElementById('rotate-confirm'),
  testPowerBtn: document.getElementById('test-power-btn'),
  powerTestStatus: document.getElementById('power-test-status'),
  publicKeyBox: document.getElementById('public-key-box'),
  publicKeyText: document.getElementById('public-key-text'),
  copyPublicKeyBtn: document.getElementById('copy-public-key'),
  manualKeyDetails: document.getElementById('manual-key-details'),
  powerSetup: document.getElementById('power-setup'),
  setupCommand: document.getElementById('setup-command'),
  copySetupCommandBtn: document.getElementById('copy-setup-command'),
  viewSetupScript: document.getElementById('view-setup-script'),
  powerHint: document.getElementById('power-hint'),
  broadcastHint: document.getElementById('broadcast-hint'),
  toasts: document.getElementById('toasts'),
};

const fields = {
  name: document.getElementById('f-name'),
  ip: document.getElementById('f-ip'),
  mac: document.getElementById('f-mac'),
  notes: document.getElementById('f-notes'),
  url: document.getElementById('f-url'),
  broadcast: document.getElementById('f-broadcast'),
  powerEnabled: document.getElementById('f-power-enabled'),
  powerOs: document.getElementById('f-power-os'),
  powerUser: document.getElementById('f-power-user'),
  powerPort: document.getElementById('f-power-port'),
  powerKey: document.getElementById('f-power-key'),
  powerOff: document.getElementById('f-power-off'),
  powerReboot: document.getElementById('f-power-reboot'),
  powerTest: document.getElementById('f-power-test'),
};

let editingId = null;
let editingMachine = null;
let pendingDeleteId = null;
let pendingPowerId = null;
let pollTimer = null;
let wakePollTimer = null;
let powerPollTimer = null;
let discoveryBusy = false;
let redirectingToLogin = false;
const cards = new Map(); // id -> element

/* ------------------------------------------------------------------
   API plumbing
   ------------------------------------------------------------------ */

async function api(path, { allowUnauthorized = false, ...options } = {}) {
  const response = await fetch(path, {
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
  });

  if (response.status === 401 && !allowUnauthorized) {
    // Session expired or revoked; the login page knows where to come back to.
    if (!redirectingToLogin) {
      redirectingToLogin = true;
      window.location.href = '/login';
    }
    throw new Error('Session expired');
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    /* empty or non-JSON body */
  }

  if (!response.ok) {
    const error = new Error(payload?.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

/* ------------------------------------------------------------------
   Toasts
   ------------------------------------------------------------------ */

let toastSeq = 0;

function showToastLayer() {
  if (typeof els.toasts.showPopover !== 'function') return;
  try {
    if (!els.toasts.matches(':popover-open')) els.toasts.showPopover();
  } catch {
    /* popover not available in this context */
  }
}

function hideToastLayerIfEmpty() {
  if (els.toasts.children.length) return;
  if (typeof els.toasts.hidePopover !== 'function') return;
  try {
    if (els.toasts.matches(':popover-open')) els.toasts.hidePopover();
  } catch {
    /* ignore */
  }
}

function toast(message, type = 'success', timeout = 4200) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.type = type;
  el.dataset.toastId = String(++toastSeq);
  el.textContent = message;
  els.toasts.append(el);
  showToastLayer();

  const remove = () => {
    if (!el.isConnected) return;
    el.classList.add('is-leaving');
    setTimeout(() => {
      el.remove();
      hideToastLayerIfEmpty();
    }, 180);
  };

  setTimeout(remove, timeout);
  el.addEventListener('click', remove);

  while (els.toasts.children.length > 4) {
    els.toasts.firstElementChild?.remove();
  }
}

/* ------------------------------------------------------------------
   Rendering
   ------------------------------------------------------------------ */

function machineState(machine) {
  const power = state.powering.get(machine.id);
  if (power && Date.now() < power.until) {
    return power.mode === 'restart' ? 'restarting' : 'shutting-down';
  }
  if (power) state.powering.delete(machine.id);

  const wakingUntil = state.waking.get(machine.id);
  if (wakingUntil && Date.now() < wakingUntil) return 'waking';
  if (wakingUntil) state.waking.delete(machine.id);

  const status = state.status[machine.id];
  if (!status) return 'unknown';
  return status.online ? 'online' : 'offline';
}

function statusLabel(machine) {
  const current = machineState(machine);

  if (current === 'waking') return 'Waking…';
  if (current === 'shutting-down') return 'Shutting down…';
  if (current === 'restarting') return 'Restarting…';
  if (current === 'unknown') return 'Checking…';
  if (current === 'online') return 'Online';
  return 'Offline';
}

function sortedMachines() {
  return [...state.machines].sort((a, b) => {
    const byFavorite = Number(Boolean(b.favorite)) - Number(Boolean(a.favorite));
    if (byFavorite) return byFavorite;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function matchesFilter(machine) {
  if (!state.filter) return true;
  const needle = state.filter.toLowerCase();
  return [machine.name, machine.ip, machine.mac, machine.notes, machine.url]
    .join(' ')
    .toLowerCase()
    .includes(needle);
}

function relativeTime(iso) {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';

  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (seconds < 45) return 'just now';

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;

  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} d ago`;

  return new Date(iso).toLocaleDateString();
}

function createCard(machine) {
  const node = els.template.content.firstElementChild.cloneNode(true);
  const id = machine.id;
  node.dataset.id = id;
  node.classList.add('is-entering');
  node.addEventListener(
    'animationend',
    () => node.classList.remove('is-entering'),
    { once: true },
  );

  node.querySelector('.js-ip').textContent = machine.ip;
  node.querySelector('.js-mac').textContent = machine.mac;

  // Handlers look the machine up at click time: editing replaces the object.
  node.querySelector('.js-wake').addEventListener('click', () => wakeMachine(id));
  node.querySelector('.js-power').addEventListener('click', () => {
    const current = state.machines.find((m) => m.id === id);
    if (current) openPowerDialog(current);
  });
  node.querySelector('.js-fav').addEventListener('click', () => toggleFavorite(id));
  node.querySelector('.js-edit').addEventListener('click', () => {
    const current = state.machines.find((m) => m.id === id);
    if (current) openEditDialog(current);
  });
  node.querySelector('.js-delete').addEventListener('click', () => {
    const current = state.machines.find((m) => m.id === id);
    if (current) openDeleteDialog(current);
  });

  return node;
}

function updateCard(node, machine) {
  node.querySelector('.card-name').textContent = machine.name;
  node.querySelector('.card-name').title = machine.name;
  node.querySelector('.js-ip').textContent = machine.ip;
  node.querySelector('.js-mac').textContent = machine.mac;

  const current = machineState(machine);
  node.dataset.state = current;
  node.querySelector('.status-dot').dataset.state = current;
  node.querySelector('.status-text').textContent = statusLabel(machine);

  const favoriteButton = node.querySelector('.js-fav');
  favoriteButton.classList.toggle('is-fav', Boolean(machine.favorite));
  favoriteButton.setAttribute('aria-pressed', String(Boolean(machine.favorite)));
  favoriteButton.title = machine.favorite ? 'Remove from favorites' : 'Add to favorites';

  const link = node.querySelector('.js-link');
  if (machine.url) {
    link.href = machine.url;
    link.title = machine.url;
    link.hidden = false;
  } else {
    link.removeAttribute('href');
    link.hidden = true;
  }

  const notes = node.querySelector('.js-notes');
  if (machine.notes) {
    notes.textContent = machine.notes;
    notes.title = machine.notes;
    notes.hidden = false;
  } else {
    notes.textContent = '';
    notes.removeAttribute('title');
    notes.hidden = true;
  }

  const seen = node.querySelector('.js-seen');
  if (current === 'offline' && machine.lastSeenAt) {
    seen.textContent = `Last seen ${relativeTime(machine.lastSeenAt)}`;
    seen.hidden = false;
  } else {
    seen.textContent = '';
    seen.hidden = true;
  }

  // Waking is only an action when the machine is actually off.
  const wakeButton = node.querySelector('.js-wake');
  const wakeLabel = wakeButton.querySelector('span');
  const powerButton = node.querySelector('.js-power');

  powerButton.hidden = !(machine.power?.enabled && current === 'online');

  if (state.sending.has(machine.id)) {
    wakeButton.hidden = false;
    wakeButton.disabled = true;
    wakeButton.classList.add('is-busy');
    wakeLabel.textContent = 'Sending…';
  } else if (current === 'online') {
    wakeButton.hidden = true;
    wakeButton.disabled = false;
    wakeButton.classList.remove('is-busy');
  } else if (current === 'shutting-down' || current === 'restarting') {
    wakeButton.hidden = true;
    wakeButton.disabled = false;
    wakeButton.classList.remove('is-busy');
  } else if (current === 'waking') {
    wakeButton.hidden = false;
    wakeButton.disabled = true;
    wakeButton.classList.add('is-busy');
    wakeLabel.textContent = 'Waking…';
  } else {
    wakeButton.hidden = false;
    wakeButton.disabled = false;
    wakeButton.classList.remove('is-busy');
    wakeLabel.textContent = 'Wake';
  }
}

function render() {
  const ordered = sortedMachines();
  const visible = ordered.filter(matchesFilter);
  const available = new Set(ordered.map((m) => m.id));

  for (const [id, node] of cards) {
    if (!available.has(id)) {
      node.remove();
      cards.delete(id);
    }
  }

  for (const machine of ordered) {
    let node = cards.get(machine.id);
    if (!node) {
      node = createCard(machine);
      cards.set(machine.id, node);
      els.grid.append(node);
    }
    updateCard(node, machine);
    node.style.display = matchesFilter(machine) ? '' : 'none';
  }

  // Keep DOM order in sync with the sorted order, but do nothing when it
  // already matches: re-inserting nodes restarts CSS animations and flickers.
  const currentOrder = [...els.grid.children].map((node) => node.dataset.id);
  const desiredOrder = ordered.map((machine) => machine.id);
  const orderMatches =
    currentOrder.length === desiredOrder.length &&
    desiredOrder.every((id, index) => currentOrder[index] === id);

  if (!orderMatches) {
    for (const machine of ordered) {
      const node = cards.get(machine.id);
      if (node) els.grid.append(node);
    }
  }

  const total = ordered.length;
  const online = ordered.filter((m) => machineState(m) === 'online').length;
  const offline = ordered.filter((m) => machineState(m) === 'offline').length;

  els.statOnline.textContent = String(online);
  els.statOffline.textContent = String(offline);
  els.statTotal.textContent = String(total);

  els.empty.hidden = total > 0;
  els.grid.hidden = total === 0;
  els.noResults.hidden = !(total > 0 && visible.length === 0);

  els.wakeAllBtn.disabled = total === 0;
  els.filterCount.hidden = !state.filter;
  els.filterCount.textContent = state.filter ? `${visible.length} of ${total}` : '';
  els.lastChecked.textContent = state.lastChecked
    ? `updated ${formatClock(state.lastChecked)}`
    : 'never checked';

  els.footerStatus.textContent = state.reachedServer
    ? `${total} ${total === 1 ? 'machine' : 'machines'} · server connected`
    : 'server unreachable';
}

function formatClock(date) {
  return new Date(date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/* ------------------------------------------------------------------
   Data loading
   ------------------------------------------------------------------ */

async function loadMachines() {
  try {
    const data = await api(API.machines);
    state.machines = data.machines || [];
    state.reachedServer = true;
  } catch (error) {
    state.reachedServer = false;
    toast(`Could not load machines: ${error.message}`, 'error', 7000);
  }
  render();
}

async function refreshStatus(force = true) {
  if (!state.machines.length) {
    state.lastChecked = new Date();
    render();
    return;
  }

  try {
    const data = await api(`${API.status}${force ? '?force=1' : ''}`);
    state.status = data.status || {};
    state.lastChecked = new Date();
    state.reachedServer = true;

    for (const machine of state.machines) {
      const status = state.status[machine.id];
      if (status?.lastSeenAt) machine.lastSeenAt = status.lastSeenAt;
      if (status?.online && state.waking.has(machine.id)) {
        state.waking.delete(machine.id);
        toast(`${machine.name} is online`, 'success');
      }
    }
  } catch (error) {
    state.reachedServer = false;
    if (error.status !== 0) toast(`Status check failed: ${error.message}`, 'error');
  }

  render();
}

async function loadNetworkInfo() {
  try {
    const network = await api(API.network);
    const interfaces = network.interfaces || [];
    const iface = interfaces.find((entry) => entry.primary) || interfaces[0];
    state.primaryAddress = iface?.address || null;
    if (iface) {
      els.broadcastHint.textContent =
        `Your subnet broadcast is ${iface.broadcast}. Default is the global broadcast 255.255.255.255.`;
    }
  } catch {
    /* network info is a nicety, not required */
  }
}

/* ------------------------------------------------------------------
   Polling
   ------------------------------------------------------------------ */

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    refreshStatus();
  }, POLL_INTERVAL_MS);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshStatus();
  });
}

function startWakeWatch() {
  clearInterval(wakePollTimer);
  if (!state.waking.size) return;

  wakePollTimer = setInterval(async () => {
    for (const [id, until] of state.waking) {
      if (Date.now() > until) {
        state.waking.delete(id);
        const machine = state.machines.find((m) => m.id === id);
        if (machine && !state.status[id]?.online) {
          toast(
            `${machine.name} did not come online. Check Wake-on-LAN in its BIOS and NIC settings.`,
            'warn',
            8000,
          );
        }
      }
    }

    if (!state.waking.size) {
      clearInterval(wakePollTimer);
      wakePollTimer = null;
      render();
      return;
    }

    await refreshStatus(true);
  }, WAKE_POLL_INTERVAL_MS);
}

/* ------------------------------------------------------------------
   Actions
   ------------------------------------------------------------------ */

async function wakeMachine(id) {
  const machine = state.machines.find((m) => m.id === id);
  if (!machine || state.sending.has(id)) return;
  if (machineState(machine) === 'online') return;

  state.sending.add(id);
  render();

  try {
    const result = await api(API.wake(id), { method: 'POST' });
    state.waking.set(id, Date.now() + WAKE_WINDOW_MS);
    toast(
      `Magic packet sent to ${machine.name} · ${result.sent} packets to ${result.targets.join(' + ')}`,
      'success',
      5200,
    );
    startWakeWatch();
    setTimeout(() => refreshStatus(true), 6000);
  } catch (error) {
    toast(`Could not wake ${machine.name}: ${error.message}`, 'error', 6000);
  } finally {
    state.sending.delete(id);
    render();
  }
}

async function toggleFavorite(id) {
  const machine = state.machines.find((m) => m.id === id);
  if (!machine) return;

  const favorite = !machine.favorite;
  try {
    const { machine: updated } = await api(`/api/machines/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ favorite }),
    });
    Object.assign(machine, updated);
    render();
  } catch (error) {
    toast(`Could not update favorite: ${error.message}`, 'error');
  }
}

async function wakeAll() {
  if (!state.machines.length) return;

  els.wakeAllBtn.disabled = true;
  try {
    const result = await api(API.wakeAll, { method: 'POST' });
    for (const machine of state.machines) {
      state.waking.set(machine.id, Date.now() + WAKE_WINDOW_MS);
    }
    toast(
      result.woken === result.results.length
        ? `Magic packets sent to all ${result.results.length} machines`
        : `Magic packets sent to ${result.woken} of ${result.results.length} machines`,
      result.woken === result.results.length ? 'success' : 'warn',
    );
    render();
    startWakeWatch();
    setTimeout(() => refreshStatus(true), 8000);
  } catch (error) {
    toast(`Wake all failed: ${error.message}`, 'error', 6000);
  } finally {
    els.wakeAllBtn.disabled = state.machines.length === 0;
  }
}

/* ------------------------------------------------------------------
   Power control
   ------------------------------------------------------------------ */

async function generatePowerKey() {
  if (!editingId) {
    showPowerStatus('Save the machine first.', 'error');
    return;
  }

  const button = els.generatePowerKeyBtn;
  const previous = button.textContent;
  button.disabled = true;
  button.textContent = 'Generating…';
  showPowerStatus('');

  try {
    const result = await api(`/api/machines/${editingId}/power/key`, { method: 'POST' });
    fields.powerKey.value = result.keyPath;
    els.publicKeyText.value = result.publicKey;
    els.publicKeyBox.hidden = false;

    state.setupPublicKey = result.publicKey;
    state.setupTab = fields.powerOs.value === 'windows' ? 'windows' : 'linux';
    if (!fields.powerUser.value.trim()) fields.powerUser.value = DEFAULT_POWER_USER;
    els.powerSetup.hidden = false;
    renderSetupCommand();

    const machine = state.machines.find((m) => m.id === editingId);
    if (machine) {
      if (!machine.power) machine.power = {};
      machine.power.keyPath = result.keyPath;
    }

    showPowerStatus(
      result.created ? 'Key created. Add the public key on the target.' : 'Existing key loaded.',
      'ok',
    );
  } catch (error) {
    showPowerStatus(error.message, 'error');
  } finally {
    button.textContent = previous;
    refreshPowerControls();
  }
}

async function testPowerConnection() {
  if (!editingId) {
    showPowerStatus('Save the machine first.', 'error');
    return;
  }

  const button = els.testPowerBtn;
  const previous = button.textContent;
  button.disabled = true;
  button.textContent = 'Testing…';
  showPowerStatus('Testing current settings…');

  try {
    const result = await api(`/api/machines/${editingId}/power/test`, {
      method: 'POST',
      body: JSON.stringify({ power: powerFromForm() }),
    });
    showPowerStatus(result.output ? `SSH OK: ${result.output}` : 'SSH OK', 'ok');
  } catch (error) {
    showPowerStatus(error.message, 'error');
  } finally {
    button.textContent = previous;
    refreshPowerControls();
  }
}

async function copyPublicKey() {
  const value = els.publicKeyText.value.trim();
  if (!value) return;

  try {
    await navigator.clipboard.writeText(value);
    toast('Public key copied', 'success');
  } catch {
    els.publicKeyText.select();
    toast('Press Ctrl+C to copy the key', 'info');
  }
}

function openPowerDialog(machine) {
  pendingPowerId = machine.id;
  els.powerDialogTitle.textContent = `Power options for ${machine.name}`;
  els.powerDialogSub.textContent =
    `Shut down or restart ${machine.power?.user || 'the machine'}@${machine.ip} over SSH. ` +
    'Unsaved work will be lost.';
  els.powerError.hidden = true;
  els.powerError.textContent = '';
  setPowerButtonsDisabled(false);
  openDialog(els.powerDialog);
}

function setPowerButtonsDisabled(disabled) {
  els.powerOffBtn.disabled = disabled;
  els.powerRestartBtn.disabled = disabled;
}

function showPowerError(message) {
  els.powerError.textContent = message;
  els.powerError.hidden = false;
}

async function runPowerAction(action) {
  const id = pendingPowerId;
  const machine = state.machines.find((m) => m.id === id);
  if (!machine) return;

  setPowerButtonsDisabled(true);
  els.powerError.hidden = true;

  try {
    // The UI calls it "restart"; the API accepts "reboot".
    await api(`/api/machines/${id}/power`, {
      method: 'POST',
      body: JSON.stringify({ action: action === 'restart' ? 'reboot' : 'off' }),
    });

    closeDialog(els.powerDialog);
    state.powering.set(id, {
      until: Date.now() + POWER_WINDOW_MS,
      mode: action === 'restart' ? 'restart' : 'off',
      sawOffline: false,
    });
    render();
    toast(`${machine.name}: ${action === 'restart' ? 'restart' : 'shutdown'} sent`, 'success');
    startPowerWatch();
    setTimeout(() => refreshStatus(true), 6000);
  } catch (error) {
    showPowerError(error.message);
    setPowerButtonsDisabled(false);
  }
}

function startPowerWatch() {
  clearInterval(powerPollTimer);
  if (!state.powering.size) return;

  powerPollTimer = setInterval(async () => {
    for (const [id, entry] of state.powering) {
      if (Date.now() > entry.until) {
        state.powering.delete(id);
        const machine = state.machines.find((m) => m.id === id);
        if (machine) {
          const outcome = entry.mode === 'restart' ? 'restart could not be confirmed' : 'did not shut down';
          toast(`${machine.name} ${outcome}.`, 'warn', 8000);
        }
      }
    }

    if (!state.powering.size) {
      clearInterval(powerPollTimer);
      powerPollTimer = null;
      render();
      return;
    }

    await refreshStatus(true);

    for (const [id, entry] of state.powering) {
      const machine = state.machines.find((m) => m.id === id);
      if (!machine) {
        state.powering.delete(id);
        continue;
      }

      const online = state.status[id]?.online;

      if (entry.mode === 'off' && online === false) {
        state.powering.delete(id);
        toast(`${machine.name} is off`, 'success');
      }

      if (entry.mode === 'restart') {
        if (online === false) entry.sawOffline = true;
        else if (entry.sawOffline && online === true) {
          state.powering.delete(id);
          toast(`${machine.name} is back online`, 'success');
        }
      }
    }

    if (!state.powering.size) {
      clearInterval(powerPollTimer);
      powerPollTimer = null;
    }
    render();
  }, POWER_POLL_INTERVAL_MS);
}

/* ------------------------------------------------------------------
   Add / edit dialog
   ------------------------------------------------------------------ */

function resetForm() {
  els.form.reset();
  fields.powerUser.value = DEFAULT_POWER_USER;
  els.formError.hidden = true;
  els.formError.textContent = '';
  hideFormNotice();
  els.publicKeyBox.hidden = true;
  els.publicKeyText.value = '';
  if (els.manualKeyDetails) els.manualKeyDetails.open = false;
  state.setupPublicKey = null;
  els.powerSetup.hidden = true;
  els.setupCommand.value = '';
  els.viewSetupScript.href = '#';
  els.powerTestStatus.textContent = '';
  els.powerTestStatus.className = 'hint';
  for (const input of Object.values(fields)) input.removeAttribute('aria-invalid');
  refreshPowerControls();
}

function showPowerStatus(message, type = '') {
  els.powerTestStatus.textContent = message;
  els.powerTestStatus.className = type === 'ok' ? 'hint is-ok' : type === 'error' ? 'hint is-error' : 'hint';
}

function powerFromForm() {
  return {
    enabled: fields.powerEnabled.checked,
    os: fields.powerOs.value,
    user: fields.powerUser.value.trim() || DEFAULT_POWER_USER,
    port: Number(fields.powerPort.value) || 22,
    keyPath: fields.powerKey.value.trim(),
    commandOff: fields.powerOff.value.trim(),
    commandReboot: fields.powerReboot.value.trim(),
    commandTest: fields.powerTest.value.trim(),
  };
}

function setupOrigin() {
  const host = window.location.hostname;
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (local && state.primaryAddress) {
    const port = window.location.port ? `:${window.location.port}` : '';
    return `http://${state.primaryAddress}${port}`;
  }
  return window.location.origin;
}

function updateSetupTabs() {
  for (const button of els.powerSetup.querySelectorAll('[data-setup-tab]')) {
    const active = button.dataset.setupTab === state.setupTab;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', String(active));
  }
}

function renderSetupCommand() {
  if (!state.setupPublicKey) return;

  const origin = setupOrigin();
  const key = state.setupPublicKey;
  const command = state.setupTab === 'windows'
    ? `$env:WOLDOCK_PUBLIC_KEY='${key}'; irm ${origin}/setup/power-windows.ps1 | iex`
    : `curl -fsSL ${origin}/setup/power-linux.sh | sudo bash -s -- '${key}'`;

  els.setupCommand.value = command;
  els.viewSetupScript.href = `${origin}/setup/power-${state.setupTab}.${state.setupTab === 'windows' ? 'ps1' : 'sh'}`;
  els.viewSetupScript.textContent = state.setupTab === 'windows' ? 'View PowerShell script' : 'View shell script';
  updateSetupTabs();
}

async function copySetupCommand() {
  const value = els.setupCommand.value.trim();
  if (!value) return;

  try {
    await navigator.clipboard.writeText(value);
    toast('Setup command copied', 'success');
  } catch {
    els.setupCommand.select();
    toast('Press Ctrl+C to copy the command', 'info');
  }
}

function openRotateDialog() {
  if (!editingId || !fields.powerKey.value.trim()) return;
  els.rotateError.hidden = true;
  els.rotateError.textContent = '';
  els.rotateConfirmBtn.disabled = false;
  els.rotateConfirmBtn.textContent = 'Rotate key';
  openDialog(els.rotateDialog);
}

async function confirmRotateKey() {
  const id = editingId;
  if (!id) return;

  els.rotateConfirmBtn.disabled = true;
  const previous = els.rotateConfirmBtn.textContent;
  els.rotateConfirmBtn.textContent = 'Rotating…';
  els.rotateError.hidden = true;

  try {
    const result = await api(`/api/machines/${id}/power/key/rotate`, { method: 'POST' });

    const machine = state.machines.find((m) => m.id === id);
    if (machine) {
      if (!machine.power) machine.power = {};
      machine.power.keyPath = result.keyPath;
    }

    fields.powerKey.value = result.keyPath;
    els.publicKeyText.value = result.publicKey;
    els.publicKeyBox.hidden = false;

    state.setupPublicKey = result.publicKey;
    state.setupTab = fields.powerOs.value === 'windows' ? 'windows' : 'linux';
    els.powerSetup.hidden = false;
    renderSetupCommand();

    closeDialog(els.rotateDialog);
    if (result.warning) toast(result.warning, 'warn', 9000);
    else toast('SSH key rotated and the old key removed.', 'success');
  } catch (error) {
    els.rotateError.textContent = error.message;
    els.rotateError.hidden = false;
  } finally {
    els.rotateConfirmBtn.disabled = false;
    els.rotateConfirmBtn.textContent = previous;
  }
}

function refreshPowerControls() {
  const enabled = fields.powerEnabled.checked;
  for (const control of els.powerFields.querySelectorAll('input, select, textarea, button')) {
    control.disabled = !enabled;
  }

  els.rotatePowerKeyBtn.hidden = !(editingId && fields.powerKey.value.trim());

  if (!editingId) {
    els.generatePowerKeyBtn.disabled = true;
    els.testPowerBtn.disabled = true;
  }
}

function openAddDialog() {
  editingId = null;
  editingMachine = null;
  resetForm();
  els.dialogTitle.textContent = 'Add machine';
  els.dialogSub.textContent = 'Only the IP and MAC are required.';
  els.saveBtn.textContent = 'Add machine';
  els.powerDetails.open = false;
  els.powerHint.hidden = false;
  els.powerHint.textContent = 'Save the machine first, then edit it to generate a key and test the connection.';
  openDialog(els.dialog);
  fields.name.focus();
}

function openEditDialog(machine) {
  editingId = machine.id;
  editingMachine = machine;
  resetForm();
  els.dialogTitle.textContent = 'Edit machine';
  els.dialogSub.textContent = machine.ip;
  els.saveBtn.textContent = 'Save changes';
  fields.name.value = machine.name;
  fields.ip.value = machine.ip;
  fields.mac.value = machine.mac;
  fields.notes.value = machine.notes || '';
  fields.url.value = machine.url || '';
  fields.broadcast.value = machine.broadcast && machine.broadcast !== '255.255.255.255' ? machine.broadcast : '';

  const power = machine.power || {};
  fields.powerEnabled.checked = Boolean(power.enabled);
  fields.powerOs.value = power.os === 'windows' ? 'windows' : 'linux';
  fields.powerUser.value = power.user || DEFAULT_POWER_USER;
  fields.powerPort.value = power.port || 22;
  fields.powerKey.value = power.keyPath || '';
  fields.powerOff.value = power.commandOff || '';
  fields.powerReboot.value = power.commandReboot || '';
  fields.powerTest.value = power.commandTest || '';

  els.powerDetails.open = Boolean(power.enabled);
  els.powerHint.hidden = true;
  refreshPowerControls();

  openDialog(els.dialog);
  fields.name.focus();
  fields.name.select();
}

function openDialog(dialog) {
  if (!dialog.open) dialog.showModal();

  if (dialog === els.dialog) {
    const advanced = els.dialog.querySelector('.advanced');
    if (advanced) advanced.open = Boolean(fields.broadcast.value);
  }
}

function closeDialog(dialog) {
  if (dialog?.open) dialog.close();
}

function showFormError(message) {
  els.formError.textContent = message;
  els.formError.hidden = false;
}

function showFormNotice(message) {
  els.formNotice.textContent = message;
  els.formNotice.hidden = false;
}

function hideFormNotice() {
  els.formNotice.textContent = '';
  els.formNotice.hidden = true;
}

async function submitForm(event) {
  event.preventDefault();
  els.formError.hidden = true;
  hideFormNotice();

  const payload = {
    name: fields.name.value.trim(),
    ip: fields.ip.value.trim(),
    mac: fields.mac.value.trim(),
    notes: fields.notes.value.trim(),
    url: fields.url.value.trim(),
    favorite: Boolean(editingMachine?.favorite),
    broadcast: fields.broadcast.value.trim() || '255.255.255.255',
    power: powerFromForm(),
  };

  els.saveBtn.disabled = true;
  const previousLabel = els.saveBtn.textContent;
  els.saveBtn.textContent = 'Saving…';

  try {
    if (editingId) {
      const { machine } = await api(`/api/machines/${editingId}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      const index = state.machines.findIndex((m) => m.id === editingId);
      if (index >= 0) state.machines[index] = machine;
      toast(`Updated ${machine.name}`, 'success');
    } else {
      const { machine } = await api(API.machines, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      state.machines.push(machine);
      toast(`${machine.name} added`, 'success');
    }

    closeDialog(els.dialog);
    render();
    refreshStatus(true);
  } catch (error) {
    showFormError(error.message);
    if (/address/i.test(error.message)) fields.ip.setAttribute('aria-invalid', 'true');
    if (/MAC/i.test(error.message)) fields.mac.setAttribute('aria-invalid', 'true');
  } finally {
    els.saveBtn.disabled = false;
    els.saveBtn.textContent = previousLabel;
  }
}

async function detectMacAddress() {
  const ip = fields.ip.value.trim();
  hideFormNotice();

  if (!ip) {
    showFormError('Enter the IP address first, then press Detect.');
    fields.ip.focus();
    return;
  }

  els.detectBtn.disabled = true;
  const previousLabel = els.detectBtn.textContent;
  els.detectBtn.textContent = 'Detecting…';
  els.formError.hidden = true;

  try {
    const { mac } = await api(API.detect(ip));
    fields.mac.value = mac;
    fields.mac.removeAttribute('aria-invalid');
    els.formError.hidden = true;
    showFormNotice(`MAC detected: ${mac}`);
  } catch (error) {
    // Inline, not a toast: dialogs live in the top layer and would cover it.
    showFormError(error.message);
  } finally {
    els.detectBtn.disabled = false;
    els.detectBtn.textContent = previousLabel;
  }
}

/* ------------------------------------------------------------------
   Delete dialog
   ------------------------------------------------------------------ */

function openDeleteDialog(machine) {
  pendingDeleteId = machine.id;
  els.confirmText.textContent =
    `"${machine.name}" will be removed from the dashboard. Generated SSH key files are deleted too; ` +
    'the target may still trust the old key until you remove it there.';
  openDialog(els.confirm);
}

async function confirmDelete() {
  if (!pendingDeleteId) return;
  const machine = state.machines.find((m) => m.id === pendingDeleteId);

  els.confirmDeleteBtn.disabled = true;
  try {
    await api(`/api/machines/${pendingDeleteId}`, { method: 'DELETE' });
    state.machines = state.machines.filter((m) => m.id !== pendingDeleteId);
    state.waking.delete(pendingDeleteId);
    state.powering.delete(pendingDeleteId);
    delete state.status[pendingDeleteId];
    cards.get(pendingDeleteId)?.remove();
    cards.delete(pendingDeleteId);
    toast(`${machine?.name || 'Machine'} removed`, 'info');
    closeDialog(els.confirm);
    render();
  } catch (error) {
    toast(`Could not remove: ${error.message}`, 'error', 6000);
  } finally {
    els.confirmDeleteBtn.disabled = false;
    pendingDeleteId = null;
  }
}

/* ------------------------------------------------------------------
   Network discovery
   ------------------------------------------------------------------ */

async function openDiscoverDialog() {
  openDialog(els.discoverDialog);
  await scanNetwork();
}

async function scanNetwork() {
  if (discoveryBusy) return;
  discoveryBusy = true;
  els.rescanBtn.disabled = true;
  els.discoverSub.textContent = 'Scanning your local network…';
  els.discoverList.replaceChildren(
    makeDiscoverMessage('Pinging every address on your subnet. This takes a few seconds…'),
  );

  try {
    renderDiscovered(await api(API.discover));
  } catch (error) {
    els.discoverSub.textContent = 'Scan failed';
    els.discoverList.replaceChildren(makeDiscoverMessage(error.message));
  } finally {
    discoveryBusy = false;
    els.rescanBtn.disabled = false;
  }
}

function makeDiscoverMessage(text) {
  const message = document.createElement('p');
  message.className = 'discover-empty';
  message.textContent = text;
  return message;
}

function renderDiscovered(result) {
  const count = result.hosts.length;
  els.discoverSub.textContent = `${count} ${count === 1 ? 'device' : 'devices'} on ${result.subnet}`;
  els.discoverList.replaceChildren();

  if (!count) {
    els.discoverList.append(
      makeDiscoverMessage('No devices answered. Check that you are on the same network.'),
    );
    return;
  }

  for (const host of result.hosts) {
    const row = document.createElement('div');
    row.className = 'discover-row';
    if (!host.online) row.classList.add('is-idle');

    const main = document.createElement('div');
    main.className = 'discover-main';

    const name = document.createElement('span');
    name.className = 'discover-name';
    name.textContent = host.name || host.ip;

    const ip = document.createElement('span');
    ip.className = 'discover-ip mono';
    ip.textContent = host.ip;

    const mac = document.createElement('span');
    mac.className = 'discover-mac mono';
    mac.textContent = host.mac || 'no MAC seen';

    main.append(name, ip, mac);

    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'btn btn-ghost btn-small';

    if (host.added) {
      action.textContent = 'Added';
      action.disabled = true;
    } else if (!host.mac) {
      action.textContent = 'No MAC';
      action.disabled = true;
      action.title = 'A MAC address is required for Wake-on-LAN. Type it manually instead.';
    } else {
      action.textContent = 'Add';
      action.addEventListener('click', () => addDiscoveredHost(host, action));
    }

    row.append(main, action);
    els.discoverList.append(row);
  }
}

async function addDiscoveredHost(host, button) {
  button.disabled = true;
  button.textContent = 'Adding…';

  try {
    const { machine } = await api(API.machines, {
      method: 'POST',
      body: JSON.stringify({ name: host.name || host.ip, ip: host.ip, mac: host.mac }),
    });
    state.machines.push({ notes: '', url: '', favorite: false, ...machine });
    render();
    refreshStatus(true);
    button.textContent = 'Added';
    toast(`${machine.name} added`, 'success');
  } catch (error) {
    button.disabled = false;
    button.textContent = 'Add';
    toast(error.message, 'error', 6000);
  }
}

/* ------------------------------------------------------------------
   Wiring
   ------------------------------------------------------------------ */

function bindEvents() {
  els.addBtn.addEventListener('click', openAddDialog);
  els.emptyAddBtn.addEventListener('click', openAddDialog);
  els.logoutBtn.addEventListener('click', signOut);
  els.accountBtn.addEventListener('click', openAccountDialog);
  els.passwordForm.addEventListener('submit', changePassword);
  els.discoverBtn.addEventListener('click', openDiscoverDialog);
  els.rescanBtn.addEventListener('click', scanNetwork);
  els.refreshBtn.addEventListener('click', () => refreshStatus(true));
  els.wakeAllBtn.addEventListener('click', wakeAll);
  els.form.addEventListener('submit', submitForm);
  els.detectBtn.addEventListener('click', detectMacAddress);
  els.confirmDeleteBtn.addEventListener('click', confirmDelete);
  els.powerEnabled.addEventListener('change', () => {
    if (fields.powerEnabled.checked && !fields.powerUser.value.trim()) {
      fields.powerUser.value = DEFAULT_POWER_USER;
    }
    refreshPowerControls();
  });
  els.generatePowerKeyBtn.addEventListener('click', generatePowerKey);
  els.rotatePowerKeyBtn.addEventListener('click', openRotateDialog);
  els.rotateConfirmBtn.addEventListener('click', confirmRotateKey);
  els.testPowerBtn.addEventListener('click', testPowerConnection);
  els.copyPublicKeyBtn.addEventListener('click', copyPublicKey);
  els.copySetupCommandBtn.addEventListener('click', copySetupCommand);
  els.powerOffBtn.addEventListener('click', () => runPowerAction('off'));
  els.powerRestartBtn.addEventListener('click', () => runPowerAction('restart'));

  for (const tab of els.powerSetup.querySelectorAll('[data-setup-tab]')) {
    tab.addEventListener('click', () => {
      state.setupTab = tab.dataset.setupTab === 'windows' ? 'windows' : 'linux';
      fields.powerOs.value = state.setupTab;
      renderSetupCommand();
    });
  }

  fields.powerOs.addEventListener('change', () => {
    if (!els.powerSetup.hidden) {
      state.setupTab = fields.powerOs.value === 'windows' ? 'windows' : 'linux';
      renderSetupCommand();
    }
  });

  els.search.addEventListener('input', (event) => {
    state.filter = event.target.value.trim();
    render();
  });

  for (const dialog of [els.dialog, els.confirm, els.discoverDialog, els.accountDialog, els.powerDialog, els.rotateDialog]) {
    for (const button of dialog.querySelectorAll('[data-close]')) {
      button.addEventListener('click', () => closeDialog(dialog));
    }
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) closeDialog(dialog);
    });
  }

  els.dialog.addEventListener('close', () => {
    editingId = null;
    editingMachine = null;
    resetForm();
  });

  els.confirm.addEventListener('close', () => {
    pendingDeleteId = null;
  });

  els.powerDialog.addEventListener('close', () => {
    pendingPowerId = null;
    setPowerButtonsDisabled(false);
    els.powerError.hidden = true;
  });

  els.rotateDialog.addEventListener('close', () => {
    els.rotateError.hidden = true;
    els.rotateError.textContent = '';
    els.rotateConfirmBtn.disabled = false;
  });

  document.addEventListener('keydown', (event) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
    if (typing || document.querySelector('dialog[open]')) return;
    if (event.key === 'r' || event.key === 'R') {
      event.preventDefault();
      refreshStatus(true);
    }
    if (event.key === '/' || event.key === 'f') {
      event.preventDefault();
      els.search.focus();
    }
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    // Plain http:// on the LAN is not a secure context, so this quietly does
    // nothing there. The app works fine without it, just not installable.
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

async function loadVersion() {
  try {
    const health = await fetch('/api/health').then((response) => response.json());
    if (health.version) els.appVersion.textContent = `v${health.version}`;
  } catch {
    /* non-fatal */
  }
}

async function loadAuthStatus() {
  try {
    const status = await fetch('/api/auth/status').then((response) => response.json());
    const signedIn = status.mode === 'password' && status.authenticated;
    els.logoutBtn.hidden = !signedIn;
    els.accountBtn.hidden = !signedIn;
    if (signedIn) els.accountUser.textContent = status.user || 'admin';
  } catch {
    /* the page will redirect to /login if the session is really gone */
  }
}

function openAccountDialog() {
  els.passwordForm.reset();
  els.pwError.hidden = true;
  els.pwError.textContent = '';
  openDialog(els.accountDialog);
  els.pwCurrent.focus();
}

function showPasswordError(message) {
  els.pwError.textContent = message;
  els.pwError.hidden = false;
}

async function changePassword(event) {
  event.preventDefault();
  els.pwError.hidden = true;

  const current = els.pwCurrent.value;
  const next = els.pwNew.value;

  if (!current) return showPasswordError('Enter your current password.');
  if (next.length < 8) return showPasswordError('New password must be at least 8 characters.');
  if (next !== els.pwConfirm.value) return showPasswordError('New passwords do not match.');
  if (next === current) return showPasswordError('Choose a password different from the current one.');

  els.pwSave.disabled = true;
  els.pwSave.textContent = 'Updating…';

  try {
    await api('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword: current, newPassword: next }),
      allowUnauthorized: true,
    });
    closeDialog(els.accountDialog);
    els.passwordForm.reset();
    toast('Password updated. Other devices were signed out.', 'success', 6000);
  } catch (error) {
    showPasswordError(error.message);
  } finally {
    els.pwSave.disabled = false;
    els.pwSave.textContent = 'Update password';
  }
}

async function signOut() {
  els.logoutBtn.disabled = true;
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    /* leave regardless */
  }
  window.location.href = '/login';
}

async function init() {
  bindEvents();
  render();
  registerServiceWorker();
  await loadVersion();
  await loadAuthStatus();
  await loadNetworkInfo();
  await loadMachines();
  await refreshStatus(true);
  startPolling();
}

init();
