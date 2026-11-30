// Runs Claude turns for a chat and enforces approvals.
import fs from 'node:fs';
import path from 'node:path';
import { config, log } from './config.js';
import { classify, callKey, approverFor } from './policy.js';
import { buildSystemPrompt } from './prompt.js';
import { addItem, getChat, saveChat, newId } from './store.js';
import { checkpoint, changedSince } from './git.js';
import { notifyAdmin, createSafetyBackup, pruneSafetyBackups } from './ha.js';

// ASK_CLAUDE_SDK lets tests swap in a fake SDK.
const { query, prewarm } = await import(process.env.ASK_CLAUDE_SDK || '@anthropic-ai/claude-agent-sdk');

const APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;

// ---- live state ---------------------------------------------------------------

/** chatId -> Set of listener(event) */
const listeners = new Map();
/** chatId -> running turn */
const running = new Map();
/** approvalId -> pending in-chat approval */
const pendingApprovals = new Map();

const escalationsFile = path.join(config.dataDir, 'escalations.json');
/** escId -> escalation (persisted) */
const escalations = new Map();
try {
  for (const e of JSON.parse(fs.readFileSync(escalationsFile, 'utf8'))) escalations.set(e.id, e);
} catch {
  /* first run */
}
function saveEscalations() {
  const keep = [...escalations.values()].filter(
    (e) => e.status === 'pending' || Date.now() - Date.parse(e.createdAt) < 7 * 86400e3,
  );
  fs.writeFileSync(escalationsFile, JSON.stringify(keep, null, 1));
}

export function subscribe(chatId, fn) {
  if (!listeners.has(chatId)) listeners.set(chatId, new Set());
  listeners.get(chatId).add(fn);
  return () => listeners.get(chatId)?.delete(fn);
}

/** Listeners that want every event for admins (e.g. escalation list updates). */
const globalListeners = new Set();
export function subscribeGlobal(fn) {
  globalListeners.add(fn);
  return () => globalListeners.delete(fn);
}

function emit(chatId, event) {
  for (const fn of listeners.get(chatId) || []) {
    try {
      fn(event);
    } catch (err) {
      log.debug('listener error', err.message);
    }
  }
}
function emitGlobal(event) {
  for (const fn of globalListeners) {
    try {
      fn(event);
    } catch {
      /* ignore */
    }
  }
}

export function isRunning(chatId) {
  return running.has(chatId);
}

export function pendingForChat(chatId) {
  return [...pendingApprovals.values()].filter((a) => a.chatId === chatId).map(publicApproval);
}

export function listEscalations() {
  return [...escalations.values()].filter((e) => e.status === 'pending').map(publicEscalation);
}

function publicApproval(a) {
  return {
    id: a.id, chatId: a.chatId, tier: a.tier, summary: a.summary, toolName: a.toolName,
    detail: a.detail, protected: a.protected || null, requestedFor: a.userName,
  };
}
function publicEscalation(e) {
  return {
    id: e.id, chatId: e.chatId, summary: e.summary, toolName: e.toolName, detail: e.detail,
    requestedBy: e.requestedBy, createdAt: e.createdAt, status: e.status, protected: e.protected || null,
  };
}

// ---- approval details shown on cards -------------------------------------------

function describe(toolName, input) {
  const clip = (s, n = 1500) => (s && s.length > n ? `${s.slice(0, n)}\n…` : s || '');
  if (toolName === 'Edit') {
    return { kind: 'diff', file: input.file_path, before: clip(input.old_string), after: clip(input.new_string) };
  }
  if (toolName === 'MultiEdit') {
    return {
      kind: 'diff', file: input.file_path,
      before: clip((input.edits || []).map((e) => e.old_string).join('\n---\n')),
      after: clip((input.edits || []).map((e) => e.new_string).join('\n---\n')),
    };
  }
  if (toolName === 'Write') return { kind: 'file', file: input.file_path, content: clip(input.content) };
  if (toolName === 'Bash') return { kind: 'command', command: clip(input.command, 600) };
  return { kind: 'json', json: clip(JSON.stringify(input, null, 2)) };
}

// ---- approvals -----------------------------------------------------------------

export function answerApproval(approvalId, decision, user) {
  const a = pendingApprovals.get(approvalId);
  if (!a) return false;
  if (user.role !== 'admin' && user.id !== a.userId) return false;
  pendingApprovals.delete(approvalId);
  clearTimeout(a.timer);
  emit(a.chatId, { type: 'approval_resolved', id: approvalId, decision, by: user.displayName });
  a.resolve({ decision, by: user.displayName });
  return true;
}

function askInChat(turn, { tier, summary, toolName, input, protectedHit }, signal) {
  return new Promise((resolve) => {
    const id = newId('a');
    const approval = {
      id, chatId: turn.chat.id, userId: turn.user.id, userName: turn.user.displayName,
      tier, summary, toolName, detail: describe(toolName, input), protected: protectedHit,
      resolve,
    };
    approval.timer = setTimeout(() => {
      pendingApprovals.delete(id);
      emit(turn.chat.id, { type: 'approval_resolved', id, decision: 'deny', by: 'timeout' });
      resolve({ decision: 'deny', by: 'timeout' });
    }, APPROVAL_TIMEOUT_MS);
    signal?.addEventListener('abort', () => {
      if (!pendingApprovals.has(id)) return;
      pendingApprovals.delete(id);
      clearTimeout(approval.timer);
      emit(turn.chat.id, { type: 'approval_resolved', id, decision: 'deny', by: 'stopped' });
      resolve({ decision: 'deny', by: 'stopped' });
    });
    pendingApprovals.set(id, approval);
    emit(turn.chat.id, { type: 'approval', approval: publicApproval(approval) });
  });
}

async function escalate(turn, { summary, toolName, input, protectedHit }) {
  const key = callKey(toolName, input);
  // Don't spam admins if Claude retries the same thing.
  const existing = [...escalations.values()].find((e) => e.status === 'pending' && e.chatId === turn.chat.id && e.key === key);
  if (existing) return existing;

  const esc = {
    id: newId('e'), chatId: turn.chat.id, key, toolName, input, summary, protected: protectedHit || null,
    detail: describe(toolName, input), requestedBy: turn.user.displayName, requestedById: turn.user.id,
    request: turn.prompt.slice(0, 300), createdAt: new Date().toISOString(), status: 'pending',
  };
  escalations.set(esc.id, esc);
  saveEscalations();
  const item = addItem(turn.chat, { role: 'escalation', escId: esc.id, summary, status: 'pending' });
  saveChat(turn.chat);
  emit(turn.chat.id, { type: 'item', item });
  emitGlobal({ type: 'escalations', escalations: listEscalations() });

  await notifyAdmin({
    title: `Ask Claude: ${turn.user.displayName} needs approval`,
    message: `${turn.user.displayName} asked: "${turn.prompt.slice(0, 120)}"\nClaude wants to: ${summary}${protectedHit ? ` (touches protected "${protectedHit}")` : ''}`,
    actions: [
      { action: `ASKCLAUDE_APPROVE_${esc.id}`, title: 'Approve' },
      { action: `ASKCLAUDE_DENY_${esc.id}`, title: 'Decline' },
    ],
  });
  return esc;
}

/** Admin approves/declines an escalated change (from the UI or a phone notification). */
export async function answerEscalation(escId, decision, byName) {
  const esc = escalations.get(escId);
  if (!esc || esc.status !== 'pending') return false;
  esc.status = decision === 'allow' ? 'approved' : 'declined';
  esc.decidedBy = byName;
  esc.decidedAt = new Date().toISOString();
  saveEscalations();
  emitGlobal({ type: 'escalations', escalations: listEscalations() });

  const chat = getChat(esc.chatId);
  if (!chat) return true;
  const item = chat.items.find((i) => i.role === 'escalation' && i.escId === escId);
  if (item) {
    item.status = esc.status;
    item.decidedBy = byName;
  }
  saveChat(chat);
  emit(chat.id, { type: 'item_update', item });

  const requester = { id: esc.requestedById, displayName: esc.requestedBy, role: 'guarded' };
  if (decision === 'allow') {
    chat.preapproved = [...(chat.preapproved || []), esc.key];
    saveChat(chat);
    const msg =
      `[${byName} approved: "${esc.summary}". Make exactly that change now with the same tool call ` +
      `(${esc.toolName} with input ${JSON.stringify(esc.input)}), check it worked, then tell ${esc.requestedBy} it's done in plain English.]`;
    queueTurn(chat.id, requester, msg, { system: true });
  } else {
    const note = addItem(chat, { role: 'note', text: `${byName} declined: ${esc.summary}` });
    saveChat(chat);
    emit(chat.id, { type: 'item', item: note });
  }
  return true;
}

// ---- turns ---------------------------------------------------------------------

const queued = new Map(); // chatId -> [{user, text, opts}]
function queueTurn(chatId, user, text, opts) {
  if (!running.has(chatId)) {
    runTurn(chatId, user, text, opts).catch((err) => log.error('turn failed', err));
    return;
  }
  if (!queued.has(chatId)) queued.set(chatId, []);
  queued.get(chatId).push({ user, text, opts });
}

export function stopTurn(chatId) {
  const turn = running.get(chatId);
  if (!turn) return false;
  turn.abort.abort();
  return true;
}

/**
 * Run one turn of conversation.
 * @param {string} chatId
 * @param {{id:string, displayName:string, role:'admin'|'guarded'}} user
 * @param {string} text
 * @param {{system?:boolean, fallbackMode?:boolean}} opts
 */
export async function runTurn(chatId, user, text, opts = {}) {
  const chat = getChat(chatId);
  if (!chat) throw new Error('chat not found');
  if (running.has(chatId)) throw new Error('This chat is still working on the last message.');

  const turn = {
    chat, user, prompt: text, abort: new AbortController(), changes: [], startSha: null,
    checkpointed: false, toolItems: new Map(), toolInputs: new Map(), escalatedKeys: new Set(),
  };
  running.set(chatId, turn);
  emit(chatId, { type: 'running', running: true });

  if (!opts.system) {
    if (chat.items.filter((i) => i.role === 'user').length === 0) {
      chat.title = text.replace(/\s+/g, ' ').slice(0, 60);
    }
    const item = addItem(chat, { role: 'user', text, by: user.displayName });
    emit(chatId, { type: 'item', item });
  } else {
    const item = addItem(chat, { role: 'note', text: 'Approved change — continuing.' });
    emit(chatId, { type: 'item', item });
  }
  saveChat(chat);

  const systemAppend = buildSystemPrompt({
    user, adminNames: config.adminDisplayNames, fallbackMode: !!opts.fallbackMode,
    everyoneCanApproveChanges: config.everyoneCanApproveChanges,
  });

  turn.done = new Promise((resolve, reject) => {
    turn.finish = (err) => {
      turn.finish = null;
      if (err) reject(err);
      else resolve();
    };
  });
  try {
    const s = await liveSession(turn, text, systemAppend, opts);
    turn.abort.signal.addEventListener('abort', () => {
      s.q.interrupt?.().catch?.(() => {});
      // If Claude doesn't wind the turn up after an interrupt, drop the process; the next message resumes.
      setTimeout(() => {
        if (!turn.finish) return;
        closeLive(s);
        turn.finish?.(new Error('stopped'));
      }, 5000);
    });
    await turn.done;
  } catch (err) {
    const aborted = turn.abort.signal.aborted;
    if (turn.authFailed) return;
    const item = addItem(chat, {
      role: 'note',
      text: aborted ? 'Stopped.' : `Something went wrong talking to Claude: ${err.message}`,
      error: !aborted,
    });
    emit(chatId, { type: 'item', item });
    if (!aborted) log.error('query failed:', err);
  } finally {
    await finishTurn(turn);
    running.delete(chatId);
    saveChat(chat);
    emit(chatId, { type: 'running', running: false });
    const next = queued.get(chatId)?.shift();
    if (next) queueTurn(chatId, next.user, next.text, next.opts);
  }
}

// ---- Claude process options and pre-warming ---------------------------------------

/**
 * Options fixed for the life of a Claude Code process. Callbacks look up the turn
 * through `binding`, so a pre-warmed process can be bound to a turn later.
 */
function hostOptions(binding) {
  const env = { ...process.env };
  return {
    includePartialMessages: true,
    settingSources: ['project'],
    // The chat can't show these; Claude asks in its reply instead (see prompt.js).
    disallowedTools: ['AskUserQuestion'],
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    mcpServers: {
      ha: {
        type: 'stdio',
        command: 'ha-mcp',
        args: [],
        env: {
          HOMEASSISTANT_URL: `${config.supervisorUrl}/core`,
          HOMEASSISTANT_TOKEN: config.supervisorToken,
          PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin',
          HOME: env.HOME || '/data/home',
        },
      },
    },
    hooks: {
      PreToolUse: [{ hooks: [preToolUse], onFailure: 'block' }],
      PostToolUse: [{ hooks: [(input) => postToolUse(binding.turn, input)] }],
      PostToolUseFailure: [{ hooks: [(input) => postToolUse(binding.turn, input)] }],
    },
    canUseTool: (toolName, input, o) => canUseTool(binding.turn, toolName, input, o),
    env,
    stderr: (line) => log.debug('[claude]', line.trimEnd()),
  };
}

// One parked Claude Code process (with ha-mcp already connected) for the next new chat,
// so the first message doesn't wait for start-up.
let spare = null;
let prewarmFailures = 0;
const hasAuth = () => Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY);

export function ensureSpare() {
  if (!config.prewarm || !prewarm || spare || prewarmFailures >= 3 || !hasAuth()) return;
  const binding = { turn: null };
  const entry = { binding, process: null };
  spare = entry;
  prewarm({ options: hostOptions(binding), initializeTimeoutMs: 180000 })
    .then((proc) => {
      entry.process = proc;
      prewarmFailures = 0;
      log.debug('spare Claude process ready');
    })
    .catch((err) => {
      prewarmFailures++;
      log.warn(`could not pre-start Claude (${err.message}); new chats will start normally`);
      if (spare === entry) spare = null;
      if (prewarmFailures < 3) setTimeout(ensureSpare, 30000);
    });
}

// ---- one Claude process per chat ----------------------------------------------
// Starting Claude Code (and ha-mcp) takes seconds, so a chat keeps its process between
// messages and feeds each new message into it. Idle processes are closed to save memory.

const LIVE_IDLE_MS = 10 * 60 * 1000;
const LIVE_MAX = 3;
/** chatId -> { chatId, q, input, binding, abort, systemAppend, idleTimer, lastUsed, closed } */
const live = new Map();

/** An async-iterable queue of user messages: the prompt stream for a long-lived query. */
function messageQueue() {
  const items = [];
  let wake = null;
  let closed = false;
  return {
    push(text) {
      items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' });
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length) yield items.shift();
        if (closed) return;
        await new Promise((r) => (wake = r));
        wake = null;
      }
    },
  };
}

function closeLive(s) {
  if (s.closed) return;
  s.closed = true;
  clearTimeout(s.idleTimer);
  if (live.get(s.chatId) === s) live.delete(s.chatId);
  s.input.close();
  s.abort.abort();
  try {
    s.q.close?.();
  } catch {
    /* already gone */
  }
}

/** Close the least recently used idle processes so at most LIVE_MAX - 1 remain. */
function makeRoomForLive() {
  const idle = [...live.values()].filter((s) => !s.binding.turn).sort((a, b) => a.lastUsed - b.lastUsed);
  while (live.size >= LIVE_MAX && idle.length) closeLive(idle.shift());
}

/** Routes a process's messages to whichever turn is using it; a result ends that turn. */
async function pump(s) {
  try {
    for await (const msg of s.q) {
      const turn = s.binding.turn;
      if (!turn) continue;
      handleMessage(turn, msg);
      if (msg.type === 'result') {
        s.binding.turn = null;
        s.lastUsed = Date.now();
        clearTimeout(s.idleTimer);
        s.idleTimer = setTimeout(() => closeLive(s), LIVE_IDLE_MS);
        turn.finish?.();
      }
    }
    s.binding.turn?.finish?.(new Error('Claude stopped unexpectedly.'));
  } catch (err) {
    s.binding.turn?.finish?.(err);
  } finally {
    closeLive(s);
  }
}

/** Sends the turn's message to the chat's running Claude process, starting one if needed. */
async function liveSession(turn, text, systemAppend, opts) {
  const chatId = turn.chat.id;
  const existing = live.get(chatId);
  // Reuse only if the instructions are the same (same person, same mode).
  if (existing && !existing.closed && !existing.binding.turn && existing.systemAppend === systemAppend) {
    clearTimeout(existing.idleTimer);
    existing.binding.turn = turn;
    existing.input.push(text);
    return existing;
  }
  if (existing) closeLive(existing);
  makeRoomForLive();

  emit(chatId, { type: 'status', text: 'Starting…' });
  const s = await startProcess(turn, text, systemAppend, opts);
  Object.assign(s, { chatId, systemAppend, idleTimer: null, lastUsed: Date.now(), closed: false });
  live.set(chatId, s);
  pump(s);
  return s;
}

async function startProcess(turn, text, systemAppend, opts) {
  const sessionOptions = {
    cwd: config.configDir,
    additionalDirectories: ['/share'],
    model: config.model,
    permissionMode: 'default',
  };

  // A brand-new chat can use the parked process (resuming a chat needs a fresh one).
  if (!turn.chat.sessionId && !opts.fallbackMode && spare?.process) {
    const entry = spare;
    spare = null;
    entry.binding.turn = turn;
    const input = messageQueue();
    input.push(text);
    const q = entry.process.claim({ prompt: input, options: { ...sessionOptions, appendSystemPrompt: systemAppend } });
    const claimed = await entry.process.claimed.then(
      () => true,
      (err) => {
        if (String(err.message).startsWith('option_not_applied')) return true;
        log.warn('pre-started Claude refused the chat:', err.message);
        return false;
      },
    );
    setTimeout(ensureSpare, 2000);
    if (claimed) return { q, input, binding: entry.binding, abort: new AbortController() };
    entry.process.close?.();
  }

  const binding = { turn };
  const input = messageQueue();
  input.push(text);
  const abort = new AbortController();
  const q = query({
    prompt: input,
    options: {
      ...hostOptions(binding),
      ...sessionOptions,
      resume: turn.chat.sessionId || undefined,
      abortController: abort,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: systemAppend },
    },
  });
  return { q, input, binding, abort };
}

async function preToolUse(input) {
  const c = classify(input.tool_name, input.tool_input, config);
  if (c.tier === 'deny') {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: c.reason } };
  }
  if (c.tier === 'read') {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
  }
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } };
}

async function postToolUse(turn, input) {
  if (!turn) return {};
  const ch = [...turn.changes].reverse().find((x) => x.toolName === input.tool_name && x.ok === null);
  if (ch) ch.ok = input.hook_event_name !== 'PostToolUseFailure';
  return {};
}

async function canUseTool(turn, toolName, input, { signal } = {}) {
  if (!turn) return { behavior: 'deny', message: 'Not ready yet.' };
  const { chat, user } = turn;
  const c = classify(toolName, input, config);
  if (c.tier === 'deny') return { behavior: 'deny', message: c.reason };
  if (c.tier === 'read') return { behavior: 'allow', updatedInput: input };

  const key = callKey(toolName, input);
  const pre = chat.preapproved || [];
  if (pre.includes(key)) {
    chat.preapproved = pre.filter((k) => k !== key);
    saveChat(chat);
  } else {
    const who = approverFor(c.tier, user.role, {
      everyoneCanApproveChanges: config.everyoneCanApproveChanges,
      isProtected: Boolean(c.protected),
    });
    if (who === 'admin') {
      await escalate(turn, { summary: c.summary, toolName, input, protectedHit: c.protected });
      turn.escalatedKeys.add(key);
      return {
        behavior: 'deny',
        message:
          `This needs ${config.admins.length ? 'an admin' : 'the admin'}'s approval and has been sent to them (${c.summary}). ` +
          `Tell ${user.displayName} what you've asked for and why. Don't attempt this change another way.`,
      };
    }
    const r = await askInChat(turn, { tier: c.tier, summary: c.summary, toolName, input, protectedHit: c.protected }, signal);
    if (r.decision !== 'allow') {
      return {
        behavior: 'deny',
        message: r.by === 'timeout' ? 'No answer to the approval request; treat it as declined.' : `${user.displayName} declined this.`,
      };
    }
  }

  // Full config backup (incl. .storage) once per turn before the first configuration change.
  if (c.tier === 'change' && config.backupBeforeChanges && !turn.backup) {
    emit(chat.id, { type: 'status', text: 'Taking a backup first…' });
    try {
      turn.backup = await createSafetyBackup(c.summary);
      pruneSafetyBackups(config.backupsToKeep);
    } catch (err) {
      log.warn(err.message);
      return {
        behavior: 'deny',
        message: `A safety backup couldn't be taken (${err.message}), so this change wasn't made. Tell ${user.displayName}, and suggest trying again later or asking ${config.adminDisplayNames[0] || 'an admin'}.`,
      };
    } finally {
      emit(chat.id, { type: 'status', text: '' });
    }
  }

  // Checkpoint /config once per turn before the first approved change.
  if (!turn.checkpointed) {
    turn.checkpointed = true;
    turn.startSha = await checkpoint(`Checkpoint before Ask Claude change (${user.displayName}): ${c.summary}`.slice(0, 200));
  }
  turn.changes.push({ summary: c.summary, toolName, ok: null });
  return { behavior: 'allow', updatedInput: input };
}

function handleMessage(turn, msg) {
  const { chat } = turn;
  if (msg.type === 'system' && msg.subtype === 'init') {
    emit(chat.id, { type: 'status', text: '' });
    if (chat.sessionId !== msg.session_id) {
      chat.sessionId = msg.session_id;
      saveChat(chat);
    }
    const failed = (msg.mcp_servers || []).filter((s) => s.status !== 'connected');
    if (failed.length) log.warn('MCP servers not connected:', failed.map((s) => `${s.name}=${s.status}`).join(', '));
    return;
  }
  if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
    const ev = msg.event;
    if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
      emit(chat.id, { type: 'delta', text: ev.delta.text });
    }
    return;
  }
  if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
    if (msg.error === 'authentication_failed') {
      if (turn.authFailed) return;
      turn.authFailed = true;
      const item = addItem(chat, {
        role: 'note', error: true,
        text: "Claude couldn't sign in. The token in the Ask Claude add-on settings is missing or has expired — ask an admin to update it.",
      });
      emit(chat.id, { type: 'item', item });
      return;
    }
    for (const block of msg.message?.content || []) {
      if (block.type === 'text' && block.text.trim()) {
        const item = addItem(chat, { role: 'assistant', text: block.text });
        emit(chat.id, { type: 'item', item });
      } else if (block.type === 'tool_use') {
        const c = classify(block.name, block.input, config);
        const item = addItem(chat, {
          role: 'tool',
          toolUseId: block.id,
          name: friendlyToolName(block.name),
          summary: toolSummary(block.name, block.input, c),
          tier: c.tier,
          status: 'running',
        });
        turn.toolItems.set(block.id, item);
        turn.toolInputs.set(block.id, callKey(block.name, block.input));
        emit(chat.id, { type: 'item', item });
      }
    }
    saveChat(chat);
    return;
  }
  if (msg.type === 'user' && !msg.parent_tool_use_id) {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      const item = turn.toolItems.get(block.tool_use_id);
      if (!item) continue;
      const waiting = block.is_error && turn.escalatedKeys.has(turn.toolInputs.get(block.tool_use_id));
      item.status = waiting ? 'waiting' : block.is_error ? 'error' : 'done';
      emit(chat.id, { type: 'item_update', item });
    }
    return;
  }
  if (msg.type === 'result') {
    if (msg.subtype !== 'success' && !turn.authFailed) {
      const stopped = turn.abort.signal.aborted;
      const item = addItem(chat, stopped ? { role: 'note', text: 'Stopped.' } : { role: 'note', text: `Claude stopped early (${msg.subtype}).`, error: true });
      emit(chat.id, { type: 'item', item });
    }
    chat.costUsd = (chat.costUsd || 0) + (msg.total_cost_usd || 0);
  }
}

async function finishTurn(turn) {
  const { chat, user, changes } = turn;
  // Any running tool items left (e.g. after stop) are marked as interrupted.
  for (const item of turn.toolItems.values()) {
    if (item.status === 'running') {
      item.status = 'stopped';
      emit(chat.id, { type: 'item_update', item });
    }
  }
  if (!changes.length) return;

  const done = changes.filter((c) => c.ok !== false);
  const sha = await checkpoint(`Ask Claude (${user.displayName}): ${done.map((c) => c.summary).join('; ')}`.slice(0, 500));
  const files = sha && turn.startSha && sha !== turn.startSha ? await changedSince(turn.startSha) : '';
  const lines = done.map((c) => `• ${c.summary}`);
  const undo =
    (turn.backup ? `\nBackup taken first: "${turn.backup.name}".` : '') +
    (files && turn.startSha ? `\nFile changes can be undone back to checkpoint ${turn.startSha}.` : '');
  const item = addItem(chat, {
    role: 'changes',
    text: `Changes made:\n${lines.join('\n')}${undo}`,
    files,
    checkpoint: turn.startSha,
  });
  emit(chat.id, { type: 'item', item });

  if (user.role !== 'admin' && done.length) {
    await notifyAdmin({
      title: `Ask Claude: ${user.displayName} made changes`,
      message:
        `Asked: "${chat.title}"\n${lines.join('\n')}` +
        (turn.backup ? `\nBackup: ${turn.backup.name}` : '') +
        (files && turn.startSha ? `\nGit undo point: ${turn.startSha}` : '') +
        `\nCheck it in the Ask Claude chat.`,
    });
  }
}

function friendlyToolName(name) {
  if (name.startsWith('mcp__ha__')) return name.slice(9).replace(/^ha_/, '').replace(/_/g, ' ');
  return name;
}

function toolSummary(name, input, c) {
  if (name === 'Read') return `Read ${String(input.file_path || '').replace(/^\/config\//, '')}`;
  if (name === 'Grep') return `Search for "${String(input.pattern || '').slice(0, 40)}"`;
  if (name === 'Glob') return `Find files ${input.pattern || ''}`;
  if (name === 'Bash') return String(input.command || '').slice(0, 100);
  if (name === 'WebSearch') return `Search the web: ${input.query || ''}`;
  if (name === 'WebFetch') return `Read ${input.url || ''}`;
  if (name.startsWith('mcp__ha__')) {
    const target = input.entity_id || input.automation_id || input.slug || input.query || input.domain || '';
    return `${friendlyToolName(name)}${target ? `: ${typeof target === 'string' ? target : JSON.stringify(target)}` : ''}`.slice(0, 120);
  }
  return c.summary || name;
}
