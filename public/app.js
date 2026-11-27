'use strict';

/* ------------------------------------------------------------------
   Homelab dashboard — frontend
   ------------------------------------------------------------------ */

const API = {
  machines: '/api/machines',
  status: '/api/status',
  network: '/api/network',
  detect: (ip) => `/api/detect?ip=${encodeURIComponent(ip)}`,
  wake: (id) => `/api/machines/${id}/wake`,
  wakeAll: '/api/wake-all',
};

const WAKE_WINDOW_MS = 90000;
const POLL_INTERVAL_MS = 12000;
const WAKE_POLL_INTERVAL_MS = 5000;

const state = {
  machines: [],
  status: {},
  waking: new Map(), // id -> timestamp when we stop waiting
  sending: new Set(), // ids with an in-flight wake request
  filter: '',
  lastChecked: null,
  reachedServer: true,
  network: null,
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
  hostLine: document.getElementById('host-line'),
  search: document.getElementById('search-input'),
  addBtn: document.getElementById('add-btn'),
  emptyAddBtn: document.getElementById('empty-add-btn'),
  refreshBtn: document.getElementById('refresh-btn'),
  wakeAllBtn: document.getElementById('wake-all-btn'),
  dialog: document.getElementById('machine-dialog'),
  form: document.getElementById('machine-form'),
  dialogTitle: document.getElementById('dialog-title'),
  dialogSub: document.getElementById('dialog-sub'),
  formError: document.getElementById('form-error'),
  saveBtn: document.getElementById('save-btn'),
  detectBtn: document.getElementById('detect-btn'),
  confirm: document.getElementById('confirm-dialog'),
  confirmText: document.getElementById('confirm-text'),
  confirmDeleteBtn: document.getElementById('confirm-delete-btn'),
  broadcastHint: document.getElementById('broadcast-hint'),
  toasts: document.getElementById('toasts'),
};

const fields = {
  name: document.getElementById('f-name'),
  ip: document.getElementById('f-ip'),
  mac: document.getElementById('f-mac'),
  broadcast: document.getElementById('f-broadcast'),
};

let editingId = null;
let pendingDeleteId = null;
let pollTimer = null;
let wakePollTimer = null;
const cards = new Map(); // id -> element

/* ------------------------------------------------------------------
   API plumbing
   ------------------------------------------------------------------ */

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
  });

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

function toast(message, type = 'success', timeout = 4200) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.type = type;
  el.dataset.toastId = String(++toastSeq);
  el.textContent = message;
  els.toasts.append(el);

  const remove = () => {
    if (!el.isConnected) return;
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 180);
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
  if (current === 'unknown') return 'Checking…';
  if (current === 'online') return 'Online';
  return 'Offline';
}

function sortedMachines() {
  return [...state.machines].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
  );
}

function matchesFilter(machine) {
  if (!state.filter) return true;
  const needle = state.filter.toLowerCase();
  return (
    machine.name.toLowerCase().includes(needle) ||
    machine.ip.toLowerCase().includes(needle) ||
    machine.mac.toLowerCase().includes(needle)
  );
}

function createCard(machine) {
  const node = els.template.content.firstElementChild.cloneNode(true);
  node.dataset.id = machine.id;

  node.querySelector('.js-ip').textContent = machine.ip;
  node.querySelector('.js-mac').textContent = machine.mac;

  node.querySelector('.js-wake').addEventListener('click', () => wakeMachine(machine.id));
  node.querySelector('.js-edit').addEventListener('click', () => openEditDialog(machine));
  node.querySelector('.js-delete').addEventListener('click', () => openDeleteDialog(machine));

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

  // Waking is only an action when the machine is actually off.
  const wakeButton = node.querySelector('.js-wake');
  const wakeLabel = wakeButton.querySelector('span');

  if (state.sending.has(machine.id)) {
    wakeButton.hidden = false;
    wakeButton.disabled = true;
    wakeButton.classList.add('is-busy');
    wakeLabel.textContent = 'Sending…';
  } else if (current === 'online') {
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

  // Keep DOM order in sync with the sorted order.
  for (const machine of ordered) {
    const node = cards.get(machine.id);
    if (node && node !== els.grid.lastElementChild) els.grid.append(node);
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
    state.network = await api(API.network);
    const iface = state.network.interfaces?.[0];
    if (iface) {
      els.hostLine.textContent = `${state.network.hostname} · ${iface.address}`;
      els.broadcastHint.textContent =
        `Your subnet broadcast is ${iface.broadcast}. Default is the global broadcast 255.255.255.255.`;
    } else {
      els.hostLine.textContent = 'machine control';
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
   Add / edit dialog
   ------------------------------------------------------------------ */

function resetForm() {
  els.form.reset();
  els.formError.hidden = true;
  els.formError.textContent = '';
  for (const input of Object.values(fields)) input.removeAttribute('aria-invalid');
}

function openAddDialog() {
  editingId = null;
  resetForm();
  els.dialogTitle.textContent = 'Add machine';
  els.dialogSub.textContent = 'Only the IP and MAC are required.';
  els.saveBtn.textContent = 'Add machine';
  openDialog(els.dialog);
  fields.name.focus();
}

function openEditDialog(machine) {
  editingId = machine.id;
  resetForm();
  els.dialogTitle.textContent = 'Edit machine';
  els.dialogSub.textContent = machine.ip;
  els.saveBtn.textContent = 'Save changes';
  fields.name.value = machine.name;
  fields.ip.value = machine.ip;
  fields.mac.value = machine.mac;
  fields.broadcast.value = machine.broadcast && machine.broadcast !== '255.255.255.255' ? machine.broadcast : '';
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

async function submitForm(event) {
  event.preventDefault();
  els.formError.hidden = true;

  const payload = {
    name: fields.name.value.trim(),
    ip: fields.ip.value.trim(),
    mac: fields.mac.value.trim(),
    broadcast: fields.broadcast.value.trim() || '255.255.255.255',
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
  if (!ip) {
    showFormError('Enter the IP address first, then press Detect.');
    fields.ip.focus();
    return;
  }

  els.detectBtn.disabled = true;
  const previousLabel = els.detectBtn.textContent;
  els.detectBtn.textContent = 'Detecting…';

  try {
    const { mac } = await api(API.detect(ip));
    fields.mac.value = mac;
    fields.mac.removeAttribute('aria-invalid');
    els.formError.hidden = true;
    toast(`Found ${mac}`, 'success');
  } catch (error) {
    toast(error.message, 'warn', 7000);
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
  els.confirmText.textContent = `"${machine.name}" will be removed from the dashboard. Its IP and MAC are only stored in this app.`;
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
   Wiring
   ------------------------------------------------------------------ */

function bindEvents() {
  els.addBtn.addEventListener('click', openAddDialog);
  els.emptyAddBtn.addEventListener('click', openAddDialog);
  els.refreshBtn.addEventListener('click', () => refreshStatus(true));
  els.wakeAllBtn.addEventListener('click', wakeAll);
  els.form.addEventListener('submit', submitForm);
  els.detectBtn.addEventListener('click', detectMacAddress);
  els.confirmDeleteBtn.addEventListener('click', confirmDelete);

  els.search.addEventListener('input', (event) => {
    state.filter = event.target.value.trim();
    render();
  });

  for (const dialog of [els.dialog, els.confirm]) {
    for (const button of dialog.querySelectorAll('[data-close]')) {
      button.addEventListener('click', () => closeDialog(dialog));
    }
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) closeDialog(dialog);
    });
  }

  els.dialog.addEventListener('close', () => {
    editingId = null;
    resetForm();
  });

  els.confirm.addEventListener('close', () => {
    pendingDeleteId = null;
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

async function init() {
  bindEvents();
  render();
  await loadNetworkInfo();
  await loadMachines();
  await refreshStatus(true);
  startPolling();
}

init();
