// HTTP + WebSocket server: the sidebar panel (via HA ingress) and an optional fallback port.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { config, log } from './config.js';
import { createChat, getChat, listChats, canSee } from './store.js';
import {
  runTurn, stopTurn, isRunning, subscribe, subscribeGlobal, pendingForChat, listEscalations,
  answerApproval, answerEscalation, ensureSpare,
} from './agent.js';
import { subscribeEvents, pruneSafetyBackups } from './ha.js';

// ---- static files --------------------------------------------------------------

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const NODE_MODULES = path.resolve(config.publicDir, '../node_modules');
const VENDOR = {
  '/vendor/marked.js': () => path.join(NODE_MODULES, 'marked/lib/marked.esm.js'),
  '/vendor/purify.js': () => path.join(NODE_MODULES, 'dompurify/dist/purify.es.mjs'),
};

function serveStatic(req, res, pathname) {
  let file;
  let type = 'text/javascript; charset=utf-8';
  if (STATIC[pathname]) {
    [file, type] = STATIC[pathname];
    file = path.join(config.publicDir, file);
  } else if (VENDOR[pathname]) {
    try {
      file = VENDOR[pathname]();
    } catch {
      file = null;
    }
  }
  if (!file || !fs.existsSync(file)) return false;
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
  return true;
}

// ---- users ---------------------------------------------------------------------

/** Ingress passes the logged-in HA user in these headers. */
function userFromIngress(req) {
  const id = req.headers['x-remote-user-id'];
  if (!id) return null;
  const name = String(req.headers['x-remote-user-name'] || '');
  const displayName = String(req.headers['x-remote-user-display-name'] || name || 'Someone');
  const isAdmin = config.admins.includes(name.toLowerCase()) || config.admins.includes(displayName.toLowerCase());
  return { id: String(id), name, displayName, role: isAdmin ? 'admin' : 'guarded', via: 'ingress' };
}

// ---- fallback login (only when Core is down; LAN only) -------------------------

const fallbackSessions = new Map(); // token -> expiry
let failedLogins = 0;
let lockedUntil = 0;

function cookieToken(req) {
  const m = /(?:^|;\s*)ac_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
function userFromFallback(req) {
  const tok = cookieToken(req);
  const exp = tok && fallbackSessions.get(tok);
  if (!exp || exp < Date.now()) return null;
  // The fallback page is for emergencies with HA down; whoever has the password can approve changes
  // themselves (every change still shows an approval card).
  return { id: 'fallback', name: 'fallback', displayName: 'Fallback user', role: 'admin', via: 'fallback' };
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
const LOGIN_PAGE = (msg = '') => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ask Claude – fallback</title><link rel="stylesheet" href="./styles.css"></head>
<body class="login"><form method="post" action="./login"><h1>Ask Claude</h1>
<p>Home Assistant isn't answering, so you're on the fallback page. Enter the fallback password.</p>
${msg ? `<p class="err">${msg}</p>` : ''}<input type="password" name="password" autofocus autocomplete="current-password">
<button type="submit">Sign in</button></form></body></html>`;

async function readBody(req, limit = 4096) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) break;
  }
  return body;
}

// ---- HTTP handler --------------------------------------------------------------

function makeHandler(mode) {
  return async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;

    if (mode === 'ingress' && !config.ingressProxyIps.includes(remoteIp(req))) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
      return;
    }
    if (pathname === '/styles.css' || pathname === '/icon.svg') {
      if (serveStatic(req, res, pathname)) return;
    }

    if (mode === 'fallback') {
      if (pathname === '/login' && req.method === 'POST') {
        if (Date.now() < lockedUntil) {
          res.writeHead(429, { 'Content-Type': 'text/html' }).end(LOGIN_PAGE('Too many attempts. Try again in a minute.'));
          return;
        }
        const pw = new URLSearchParams(await readBody(req)).get('password') || '';
        if (config.fallbackPassword && safeEqual(pw, config.fallbackPassword)) {
          failedLogins = 0;
          const tok = crypto.randomBytes(32).toString('hex');
          fallbackSessions.set(tok, Date.now() + 12 * 3600e3);
          res.writeHead(303, { 'Set-Cookie': `ac_session=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`, Location: './' }).end();
        } else {
          if (++failedLogins >= 5) {
            lockedUntil = Date.now() + 60e3;
            failedLogins = 0;
          }
          res.writeHead(401, { 'Content-Type': 'text/html' }).end(LOGIN_PAGE('Wrong password.'));
        }
        return;
      }
      if (!userFromFallback(req)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(LOGIN_PAGE());
        return;
      }
    } else if (!userFromIngress(req)) {
      res.writeHead(401).end('Open Ask Claude from the Home Assistant sidebar.');
      return;
    }

    if (serveStatic(req, res, pathname)) return;
    res.writeHead(404).end('Not found');
  };
}

function remoteIp(req) {
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

// ---- WebSocket protocol ----------------------------------------------------------

function attachWs(server, mode) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname !== '/ws') return socket.destroy();
    if (mode === 'ingress' && !config.ingressProxyIps.includes(remoteIp(req))) return socket.destroy();
    const user = mode === 'ingress' ? userFromIngress(req) : userFromFallback(req);
    if (!user) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, user, mode));
  });
}

function onConnection(ws, user, mode) {
  const send = (obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
  let unsubChat = null;
  let currentChat = null;
  const unsubGlobal = user.role === 'admin' ? subscribeGlobal(send) : null;

  send({
    type: 'hello',
    user: { displayName: user.displayName, role: user.role },
    fallback: mode === 'fallback',
    chats: listChats(user),
    escalations: user.role === 'admin' ? listEscalations() : [],
    configured: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY),
  });

  const openChat = (chat) => {
    unsubChat?.();
    currentChat = chat;
    unsubChat = subscribe(chat.id, send);
    send({ type: 'chat', chat: { id: chat.id, title: chat.title, ownerName: chat.ownerName, items: chat.items },
      running: isRunning(chat.id), approvals: pendingForChat(chat.id) });
  };

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    try {
      switch (msg.type) {
        case 'list_chats':
          send({ type: 'chats', chats: listChats(user) });
          break;
        case 'new_chat':
          // The chat file is created when the first message is sent.
          unsubChat?.();
          unsubChat = null;
          currentChat = null;
          break;
        case 'open_chat': {
          const chat = getChat(String(msg.chatId || ''));
          if (!chat || !canSee(user, chat)) return send({ type: 'error', message: 'Chat not found.' });
          openChat(chat);
          break;
        }
        case 'send': {
          const text = String(msg.text || '').trim().slice(0, 8000);
          if (!text) return;
          let chat = currentChat;
          if (!chat) {
            chat = createChat(user);
            openChat(chat);
          }
          if (chat.ownerId !== user.id && user.role !== 'admin') return send({ type: 'error', message: 'Not your chat.' });
          if (isRunning(chat.id)) return send({ type: 'error', message: 'Still working on the last message — wait or press Stop.' });
          runTurn(chat.id, user, text, { fallbackMode: mode === 'fallback' })
            .then(() => send({ type: 'chats', chats: listChats(user) }))
            .catch((err) => send({ type: 'error', message: err.message }));
          break;
        }
        case 'stop':
          if (currentChat) stopTurn(currentChat.id);
          break;
        case 'approve':
          if (!answerApproval(String(msg.id), msg.decision === 'allow' ? 'allow' : 'deny', user)) {
            send({ type: 'error', message: 'That approval has already been answered.' });
          }
          break;
        case 'escalation':
          if (user.role !== 'admin') return send({ type: 'error', message: 'Only an admin can answer that.' });
          await answerEscalation(String(msg.id), msg.decision === 'allow' ? 'allow' : 'deny', user.displayName);
          break;
        default:
          break;
      }
    } catch (err) {
      log.error('ws handler error', err);
      send({ type: 'error', message: err.message });
    }
  });

  ws.on('close', () => {
    unsubChat?.();
    unsubGlobal?.();
  });
}

// ---- start ---------------------------------------------------------------------

function installHouseRules() {
  const target = path.join(config.configDir, 'CLAUDE.md');
  const source = path.resolve(config.publicDir, '../house-rules.md');
  try {
    if (!fs.existsSync(target) && fs.existsSync(source)) {
      fs.copyFileSync(source, target);
      log.info('created /config/CLAUDE.md with starter house rules — edit it to suit your home');
    }
  } catch (err) {
    log.warn('could not create CLAUDE.md:', err.message);
  }
}

export function start() {
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) {
    log.warn('No Claude token or API key set — add one in the add-on Configuration tab.');
  }
  if (!config.admins.length) {
    log.warn('No admins configured — nobody can approve configuration changes. Set "admins" to your HA username.');
  }
  installHouseRules();
  ensureSpare();

  const ingress = http.createServer(makeHandler('ingress'));
  attachWs(ingress, 'ingress');
  ingress.listen(config.ingressPort, () => log.info(`panel listening on ${config.ingressPort}`));

  if (config.fallbackPassword) {
    const fb = http.createServer(makeHandler('fallback'));
    attachWs(fb, 'fallback');
    fb.listen(config.fallbackPort, () => log.info(`fallback page listening on ${config.fallbackPort} (map the port in the Network section to use it)`));
  }

  if (config.supervisorToken) {
    pruneSafetyBackups();
    setInterval(() => pruneSafetyBackups(), 24 * 60 * 60 * 1000).unref();
    subscribeEvents('mobile_app_notification_action', (data) => {
      const m = /^ASKCLAUDE_(APPROVE|DENY)_(e[a-f0-9]+)$/.exec(String(data?.action || ''));
      if (!m) return;
      const by = config.adminDisplayNames[0] || 'Admin';
      answerEscalation(m[2], m[1] === 'APPROVE' ? 'allow' : 'deny', `${by} (from phone)`)
        .catch((err) => log.warn('escalation answer failed:', err.message));
    });
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  start();
}
