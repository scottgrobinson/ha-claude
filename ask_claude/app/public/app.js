import { marked } from './vendor/marked.js';
import DOMPurify from './vendor/purify.js';

marked.setOptions({ breaks: true, gfm: true });

const $ = (sel) => document.querySelector(sel);
const els = {
  messages: $('#messages'), welcome: $('#welcome'), input: $('#input'), composer: $('#composer'),
  send: $('#btn-send'), stop: $('#btn-stop'), title: $('#chat-title'), status: $('#status'),
  chatList: $('#chat-list'), escalations: $('#escalations'),
};

const state = {
  user: null, chat: null, chats: [], running: false, approvals: new Map(), escalations: [],
  streamEl: null, streamText: '', ws: null, retry: 0, pendingSend: null,
  activity: '', typingEl: null,
};

// ---- connection ------------------------------------------------------------------

function wsUrl() {
  const base = location.href.endsWith('/') ? location.href : location.href.replace(/[^/]*$/, '');
  const u = new URL('ws', base);
  u.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.href;
}

function connect() {
  setStatus('Connecting…');
  const ws = new WebSocket(wsUrl());
  state.ws = ws;
  ws.onopen = () => {
    state.retry = 0;
    if (state.chat) send({ type: 'open_chat', chatId: state.chat.id });
  };
  ws.onmessage = (ev) => handle(JSON.parse(ev.data));
  ws.onclose = () => {
    setStatus('Reconnecting…');
    setTimeout(connect, Math.min(15000, 1000 * 2 ** state.retry++));
  };
}

function send(obj) {
  if (state.ws?.readyState === 1) state.ws.send(JSON.stringify(obj));
}

const statusInline = $('#status-inline');
function setStatus(text) {
  els.status.textContent = text || '';
  statusInline.textContent = text || '';
  statusInline.hidden = !text;
}

// ---- server events ---------------------------------------------------------------

function handle(msg) {
  switch (msg.type) {
    case 'hello':
      state.user = msg.user;
      state.chats = msg.chats;
      state.escalations = msg.escalations || [];
      renderChatList();
      renderEscalations();
      setStatus(msg.fallback ? 'Fallback mode — Home Assistant may be down' : (msg.configured ? '' : 'Not set up yet — add a Claude token in the add-on settings'));
      if (!state.chat) {
        const last = localStorageGet('lastChat');
        if (last && state.chats.some((c) => c.id === last)) send({ type: 'open_chat', chatId: last });
      }
      if (state.pendingSend) {
        send(state.pendingSend);
        state.pendingSend = null;
      }
      break;
    case 'chats':
      state.chats = msg.chats;
      renderChatList();
      break;
    case 'chat':
      state.chat = msg.chat;
      localStorageSet('lastChat', msg.chat.id);
      state.approvals = new Map((msg.approvals || []).map((a) => [a.id, a]));
      state.typingEl = null;
      state.serverRunning = msg.running;
      renderChat();
      setRunning(msg.running);
      break;
    case 'item':
      if (!state.chat) return;
      state.chat.items.push(msg.item);
      if (msg.item.role === 'assistant') clearStream();
      if (msg.item.role === 'tool') clearStream(); // any text before a tool call has already arrived as its own item
      if (msg.item.role === 'tool' && msg.item.status === 'running') state.activity = activityFor(msg.item);
      appendItem(msg.item);
      renderTyping();
      break;
    case 'item_update': {
      if (!state.chat || !msg.item) return;
      const i = state.chat.items.findIndex((x) => x.id === msg.item.id);
      if (i >= 0) state.chat.items[i] = msg.item;
      const el = document.querySelector(`[data-item="${msg.item.id}"]`);
      if (el) el.replaceWith(renderItem(msg.item));
      if (msg.item.role === 'tool' && msg.item.status !== 'running') state.activity = '';
      renderTyping();
      break;
    }
    case 'delta':
      streamDelta(msg.text);
      break;
    case 'running':
      state.serverRunning = msg.running;
      if (!msg.running) clearStream();
      state.activity = msg.running ? state.activity : '';
      setRunning(msg.running);
      break;
    case 'approval':
      state.approvals.set(msg.approval.id, msg.approval);
      appendApproval(msg.approval);
      renderTyping();
      break;
    case 'approval_resolved':
      if (msg.id) {
        state.approvals.delete(msg.id);
        document.querySelector(`[data-approval="${msg.id}"]`)?.remove();
      }
      renderTyping();
      break;
    case 'status':
      state.activity = msg.text || '';
      renderTyping();
      break;
    case 'escalations':
      state.escalations = msg.escalations;
      renderEscalations();
      break;
    case 'error':
      appendItem({ id: `err${Date.now()}`, role: 'note', text: msg.message, error: true });
      if (state.running && !state.serverRunning) {
        // The send was rejected: drop the optimistic busy state.
        setRunning(false);
      }
      break;
    default:
      break;
  }
}

// ---- rendering -------------------------------------------------------------------

function md(text) {
  return DOMPurify.sanitize(marked.parse(text || ''));
}

function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function renderChat() {
  els.messages.innerHTML = '';
  els.title.textContent = state.chat.title || 'New chat';
  if (!state.chat.items.length) els.messages.append(els.welcome);
  for (const item of state.chat.items) els.messages.append(renderItem(item));
  for (const a of state.approvals.values()) els.messages.append(renderApproval(a));
  scrollDown(true);
  renderChatList();
}

function appendItem(item) {
  els.welcome.remove();
  const node = renderItem(item);
  // Keep the live streaming bubble and approval cards at the bottom.
  const anchor = state.streamEl || els.messages.querySelector('.card.approval');
  if (anchor && anchor.parentNode === els.messages) els.messages.insertBefore(node, anchor);
  else els.messages.append(node);
  if (item.role === 'user' && state.chat?.title === 'New chat') els.title.textContent = item.text.slice(0, 60);
  scrollDown();
}

function renderItem(item) {
  let node;
  switch (item.role) {
    case 'user':
      node = el('div', 'msg user');
      if (state.user && item.by && item.by !== state.user.displayName) node.append(el('span', 'by', esc(item.by)));
      node.append(document.createTextNode(item.text));
      break;
    case 'assistant':
      node = el('div', 'msg assistant', md(item.text));
      break;
    case 'tool':
      node = el('div', `tool ${item.status} ${item.tier}`);
      node.append(el('span', 'dot'), el('span', 'txt', esc(item.summary || item.name)));
      node.title = item.summary || item.name;
      break;
    case 'escalation': {
      node = el('div', `card escalation ${item.status}`);
      const who = item.decidedBy ? ` by ${esc(item.decidedBy)}` : '';
      const label = item.status === 'pending' ? '⏳ Waiting for approval' : item.status === 'approved' ? `✅ Approved${who}` : `✋ Declined${who}`;
      node.innerHTML = `<h3>${label}</h3><p class="what">${esc(item.summary)}</p>`;
      if (item.status === 'pending' && state.user?.role === 'admin') node.append(escalationButtons(item.escId));
      break;
    }
    case 'changes':
      node = el('div', 'card changes');
      node.textContent = item.text;
      if (item.files) {
        const d = el('details');
        d.innerHTML = `<summary>Files changed</summary><pre>${esc(item.files)}</pre>`;
        node.append(d);
      }
      break;
    default:
      node = el('div', `note${item.error ? ' error' : ''}`);
      node.textContent = item.text;
  }
  node.dataset.item = item.id;
  return node;
}

function detailHtml(d) {
  if (!d) return '';
  if (d.kind === 'diff') {
    return `<details open><summary>${esc(d.file)}</summary><pre class="before">${esc(d.before)}</pre><pre class="after">${esc(d.after)}</pre></details>`;
  }
  if (d.kind === 'file') return `<details><summary>New contents of ${esc(d.file)}</summary><pre class="after">${esc(d.content)}</pre></details>`;
  if (d.kind === 'command') return `<details><summary>Command</summary><pre>${esc(d.command)}</pre></details>`;
  return `<details><summary>Details</summary><pre>${esc(d.json)}</pre></details>`;
}

function renderApproval(a) {
  const node = el('div', `card approval${a.protected ? ' protected' : ''}`);
  node.dataset.approval = a.id;
  node.innerHTML =
    (a.protected ? `<span class="badge">Touches something protected: ${esc(a.protected)}</span>` : '') +
    `<h3>${a.tier === 'change' ? 'Claude wants to change something' : 'Claude wants to do this'}</h3>` +
    `<p class="what">${esc(a.summary)}</p>${detailHtml(a.detail)}`;
  const actions = el('div', 'actions');
  const ok = el('button', 'btn primary', 'Approve');
  const no = el('button', 'btn danger', 'Don\'t');
  ok.onclick = () => answer(a.id, 'allow', node);
  no.onclick = () => answer(a.id, 'deny', node);
  actions.append(ok, no);
  node.append(actions);
  return node;
}

function appendApproval(a) {
  els.welcome.remove();
  els.messages.append(renderApproval(a));
  scrollDown(true);
  if (navigator.vibrate) navigator.vibrate(60);
}

function answer(id, decision, node) {
  node.querySelectorAll('button').forEach((b) => (b.disabled = true));
  send({ type: 'approve', id, decision });
}

function escalationButtons(escId) {
  const actions = el('div', 'actions');
  const ok = el('button', 'btn primary', 'Approve');
  const no = el('button', 'btn danger', 'Decline');
  ok.onclick = () => { ok.disabled = no.disabled = true; send({ type: 'escalation', id: escId, decision: 'allow' }); };
  no.onclick = () => { ok.disabled = no.disabled = true; send({ type: 'escalation', id: escId, decision: 'deny' }); };
  actions.append(ok, no);
  return actions;
}

function renderEscalations() {
  const list = state.user?.role === 'admin' ? state.escalations : [];
  els.escalations.hidden = !list.length;
  els.escalations.innerHTML = '';
  for (const e of list) {
    const node = el('div', 'card escalation');
    node.innerHTML =
      `<h3>${esc(e.requestedBy)} needs your approval</h3>` +
      (e.protected ? `<span class="badge">Protected: ${esc(e.protected)}</span>` : '') +
      `<p class="what">${esc(e.summary)}</p>${detailHtml(e.detail)}`;
    const actions = escalationButtons(e.id);
    const open = el('button', 'btn', 'Open chat');
    open.onclick = () => send({ type: 'open_chat', chatId: e.chatId });
    actions.append(open);
    node.append(actions);
    els.escalations.append(node);
  }
}

function renderChatList() {
  els.chatList.innerHTML = '';
  if (!state.chats.length) {
    els.chatList.innerHTML = '<li class="muted" style="padding:12px">No chats yet.</li>';
    return;
  }
  for (const c of state.chats) {
    const li = el('li');
    const b = el('button', state.chat?.id === c.id ? 'active' : '');
    const owner = !c.mine ? ` · ${esc(c.ownerName)}` : '';
    b.innerHTML = `<span>${esc(c.title)}</span><span class="meta">${timeAgo(c.updatedAt)}${owner}</span>`;
    b.onclick = () => {
      send({ type: 'open_chat', chatId: c.id });
      closeDrawer();
      if (window.matchMedia('(pointer: fine)').matches) els.input.focus();
    };
    li.append(b);
    els.chatList.append(li);
  }
}

// ---- streaming ---------------------------------------------------------------------

function streamDelta(text) {
  if (!state.streamEl) {
    els.welcome.remove();
    state.streamEl = el('div', 'msg assistant streaming');
    state.streamText = '';
    els.messages.append(state.streamEl);
  }
  state.streamText += text;
  state.streamEl.innerHTML = md(state.streamText);
  renderTyping();
  scrollDown();
}

// ---- "still working" indicator ------------------------------------------------------

function activityFor(item) {
  const s = item.summary || item.name || '';
  if (item.tier === 'change' || item.tier === 'action') return 'Waiting to make a change…';
  if (/^Search the web/.test(s)) return 'Searching the web…';
  if (/^Read |^Find files|^Search for/.test(s)) return 'Reading the configuration…';
  if (/trace/i.test(s)) return 'Checking automation history…';
  if (/history|logbook/i.test(s)) return 'Looking at history…';
  if (/log/i.test(s)) return 'Reading the logs…';
  if (/zha|zwave|z-wave|zigbee|health/i.test(s)) return 'Checking devices…';
  return 'Looking into it…';
}

/** Show animated dots with a short label whenever Claude is busy and nothing else is moving. */
function renderTyping() {
  const show = state.running && !state.streamEl && state.approvals.size === 0;
  if (!show) {
    state.typingEl?.remove();
    state.typingEl = null;
    return;
  }
  if (!state.typingEl) {
    state.typingEl = el('div', 'typing', '<span class="dots"><i></i><i></i><i></i></span><span class="label"></span>');
  }
  state.typingEl.querySelector('.label').textContent = state.activity || 'Thinking…';
  els.welcome.remove();
  els.messages.append(state.typingEl); // keep it last
  scrollDown();
}

function clearStream() {
  state.streamEl?.remove();
  state.streamEl = null;
  state.streamText = '';
}

function setRunning(running) {
  state.running = running;
  renderTyping();
  els.send.hidden = running;
  els.stop.hidden = !running;
  // Busy state is shown by the typing bubble in the chat; the status line is only for
  // lasting notices (fallback mode, not set up), so it doesn't duplicate "Working…".
}

function scrollDown(force) {
  const m = els.messages;
  const near = m.scrollHeight - m.scrollTop - m.clientHeight < 160;
  if (force || near) requestAnimationFrame(() => (m.scrollTop = m.scrollHeight));
}

// ---- UI events -----------------------------------------------------------------------

function submit(text) {
  text = text.trim();
  if (!text || state.running) return;
  const msg = { type: 'send', text };
  state.activity = 'Starting…';
  state.running = true;
  els.send.hidden = true;
  els.stop.hidden = false;
  renderTyping();
  if (state.ws?.readyState === 1) send(msg);
  else state.pendingSend = msg;
  els.input.value = '';
  autosize();
}

els.composer.addEventListener('submit', (e) => {
  e.preventDefault();
  submit(els.input.value);
});
els.input.addEventListener('keydown', (e) => {
  const desktop = window.matchMedia('(pointer: fine)').matches;
  if (e.key === 'Enter' && !e.shiftKey && desktop) {
    e.preventDefault();
    submit(els.input.value);
  }
});
els.input.addEventListener('input', autosize);
function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, window.innerHeight * 0.4)}px`;
}
els.stop.addEventListener('click', () => send({ type: 'stop' }));
document.querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => submit(c.textContent)));

function newChat() {
  closeDrawer();
  state.chat = null;
  state.approvals.clear();
  clearStream();
  state.typingEl = null;
  els.messages.innerHTML = '';
  els.messages.append(els.welcome);
  els.title.textContent = 'Ask Claude';
  localStorageSet('lastChat', '');
  send({ type: 'new_chat' });
  renderChatList();
  els.input.focus();
}
$('#btn-new').addEventListener('click', newChat);
$('#btn-new-side').addEventListener('click', newChat);
function openDrawer() {
  send({ type: 'list_chats' });
  document.body.classList.add('drawer-open');
}
$('#btn-chats').addEventListener('click', openDrawer);
$('#btn-chats-inline').addEventListener('click', openDrawer);
$('#btn-close').addEventListener('click', closeDrawer);
$('#scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeDrawer());
function closeDrawer() {
  document.body.classList.remove('drawer-open');
}

// ---- follow the Home Assistant theme ----------------------------------------------
// The panel is an iframe on HA's own origin, so we can read HA's theme variables.
const THEME_MAP = {
  '--bg': ['--primary-background-color'],
  '--surface': ['--card-background-color', '--ha-card-background', '--secondary-background-color'],
  '--text': ['--primary-text-color'],
  '--muted': ['--secondary-text-color'],
  '--border': ['--divider-color'],
  '--accent': ['--primary-color'],
  '--accent-ink': ['--text-primary-color'],
  '--code': ['--secondary-background-color'],
};
let lastTheme = '';
function syncTheme() {
  let parentDoc;
  try {
    if (window.parent === window) return;
    parentDoc = window.parent.document;
  } catch {
    return; // not same-origin (e.g. fallback page): keep our own colours
  }
  document.body.classList.add('embedded');
  const host = parentDoc.querySelector('home-assistant') || parentDoc.documentElement;
  const cs = getComputedStyle(host);
  const root = document.documentElement;
  const values = {};
  for (const [ours, theirs] of Object.entries(THEME_MAP)) {
    for (const name of theirs) {
      const v = cs.getPropertyValue(name).trim();
      if (v) { values[ours] = v; break; }
    }
  }
  const key = JSON.stringify(values);
  if (key === lastTheme || !values['--bg']) return;
  lastTheme = key;
  for (const [k, v] of Object.entries(values)) root.style.setProperty(k, v);
  root.dataset.theme = isDark(values['--bg']) ? 'dark' : 'light';
}
function isDark(color) {
  const probe = document.createElement('span');
  probe.style.color = color;
  document.body.append(probe);
  const m = getComputedStyle(probe).color.match(/\d+(\.\d+)?/g) || [255, 255, 255];
  probe.remove();
  const [r, g, b] = m.map(Number);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}
syncTheme();
setInterval(syncTheme, 3000); // picks up theme / dark-mode switches in HA

function timeAgo(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

function localStorageGet(k) {
  try { return localStorage.getItem(`askclaude.${k}`); } catch { return null; }
}
function localStorageSet(k, v) {
  try { localStorage.setItem(`askclaude.${k}`, v); } catch { /* ignore */ }
}

connect();
