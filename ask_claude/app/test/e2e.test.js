// End-to-end: real server + websocket + git, fake Claude SDK and a mock Supervisor.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import WebSocket from 'ws';

const tmp = fs.mkdtempSync(path.join(os.homedir(), '.askclaude-test-'));
const configDir = path.join(tmp, 'config');
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(configDir);
fs.mkdirSync(dataDir);
fs.writeFileSync(path.join(configDir, 'automations.yaml'), '- alias: Test\n  mode: single\n');
fs.writeFileSync(path.join(configDir, 'secrets.yaml'), 'pw: hunter2\n');
fs.writeFileSync(path.join(configDir, 'scripts.yaml'), 'notify_household:\n  mode: single\n');
const backups = [];

const notifications = [];
let supervisor;
const ingressPort = 18000 + Math.floor(Math.random() * 1000);

before(async () => {
  supervisor = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/addons/self/info') return res.end(JSON.stringify({ data: { slug: 'local_ask_claude' } }));
      if (req.url === '/backups/new/partial') {
        const b = JSON.parse(body);
        backups.push({ slug: `b${backups.length}`, name: b.name, date: new Date().toISOString(), req: b });
        return res.end(JSON.stringify({ data: { slug: `b${backups.length - 1}` } }));
      }
      if (req.url === '/backups' && req.method === 'GET') return res.end(JSON.stringify({ data: { backups } }));
      if (req.url.startsWith('/backups/') && req.method === 'DELETE') {
        const slug = req.url.split('/')[2];
        if (slug === 'stuck') { res.statusCode = 500; return res.end('{}'); }
        backups.splice(backups.findIndex((b) => b.slug === slug), 1);
        return res.end('{}');
      }
      if (req.url.startsWith('/core/api/services/')) {
        notifications.push({ url: req.url, body: JSON.parse(body || '{}') });
        return res.end('[]');
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise((r) => supervisor.listen(0, r));
  fs.writeFileSync(path.join(dataDir, 'options.json'), JSON.stringify({
    admins: ['alex'], notify_service: 'script.notify_household', notify_admin_data: '{"who":"alex"}',
    protected_entities: ['script.notify_household'], protected_keywords: ['smoke'], git_checkpoints: true,
  }));
  Object.assign(process.env, {
    OPTIONS_PATH: path.join(dataDir, 'options.json'),
    DATA_DIR: dataDir,
    HA_CONFIG_DIR: configDir,
    SUPERVISOR_URL: `http://127.0.0.1:${supervisor.address().port}`,
    SUPERVISOR_TOKEN: '',
    INGRESS_PORT: String(ingressPort),
    INGRESS_PROXY_IPS: '127.0.0.1',
    ASK_CLAUDE_SDK: new URL('./fake-sdk.js', import.meta.url).href,
    CLAUDE_CODE_OAUTH_TOKEN: 'x',
  });
  const { start } = await import('../src/server.js');
  start();
  await new Promise((r) => setTimeout(r, 200));
});

after(() => {
  supervisor.close();
  setTimeout(() => process.exit(0), 50);
});

function client(user) {
  const ws = new WebSocket(`ws://127.0.0.1:${ingressPort}/ws`, {
    headers: { 'x-remote-user-id': user.id, 'x-remote-user-name': user.name, 'x-remote-user-display-name': user.display },
  });
  const events = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    events.push(m);
    for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  return {
    ws, events,
    send: (m) => ws.send(JSON.stringify(m)),
    wait: (pred, ms = 5000) => {
      const found = events.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        waiters.push({ pred, resolve });
        setTimeout(() => reject(new Error(`timeout; last events: ${JSON.stringify(events.slice(-6)).slice(0, 1500)}`)), ms);
      });
    },
    ready: new Promise((r) => ws.on('open', r)),
  };
}

const sam = { id: 'u-k', name: 'sam', display: 'Sam' };
const alex = { id: 'u-s', name: 'alex', display: 'Alex' };

test('static page is served to the ingress proxy only', async () => {
  const res = await fetch(`http://127.0.0.1:${ingressPort}/`, { headers: { 'x-remote-user-id': 'u-k' } });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Ask Claude/);
  const v = await fetch(`http://127.0.0.1:${ingressPort}/vendor/marked.js`, { headers: { 'x-remote-user-id': 'u-k' } });
  assert.equal(v.status, 200);
  const noUser = await fetch(`http://127.0.0.1:${ingressPort}/`);
  assert.equal(noUser.status, 401);
});

test('house rules file is installed', () => {
  assert.ok(fs.existsSync(path.join(configDir, 'CLAUDE.md')));
});

test('guarded user approves an add-on restart herself', async () => {
  const k = client(sam);
  await k.ready;
  const hello = await k.wait((m) => m.type === 'hello');
  assert.equal(hello.user.role, 'guarded');
  k.send({ type: 'send', text: 'Zigbee lights not working' });
  const ap = await k.wait((m) => m.type === 'approval');
  assert.equal(ap.approval.tier, 'action');
  assert.match(ap.approval.summary, /restart/);
  k.send({ type: 'approve', id: ap.approval.id, decision: 'allow' });
  await k.wait((m) => m.type === 'running' && m.running === false);
  const changes = k.events.find((m) => m.type === 'item' && m.item.role === 'changes');
  assert.ok(changes, 'changes summary posted');
  const n = notifications.find((x) => /made changes/.test(x.body.title));
  assert.ok(n, 'Alex notified of change');
  assert.equal(n.body.who, 'alex');
  k.ws.close();
});

test('guarded user approves a config change herself: backup first, git checkpoint, Alex notified', async () => {
  const k = client(sam);
  await k.ready;
  await k.wait((m) => m.type === 'hello');
  k.send({ type: 'send', text: 'The hallway automation is broken' });
  const ap = await k.wait((m) => m.type === 'approval');
  assert.equal(ap.approval.tier, 'change');
  assert.equal(ap.approval.detail.kind, 'diff');
  k.send({ type: 'approve', id: ap.approval.id, decision: 'allow' });
  const changes = await k.wait((m) => m.type === 'item' && m.item.role === 'changes');
  assert.match(changes.item.text, /Backup taken first/);
  assert.match(fs.readFileSync(path.join(configDir, 'automations.yaml'), 'utf8'), /mode: restart/);
  assert.equal(backups.length, 1);
  assert.equal(backups[0].req.homeassistant_exclude_database, true);
  const log = execFileSync('git', ['-C', configDir, 'log', '--oneline']).toString();
  assert.match(log, /Checkpoint before Ask Claude change/);
  assert.match(log, /Ask Claude \(Sam\)/);
  const tracked = execFileSync('git', ['-C', configDir, 'ls-files']).toString();
  assert.doesNotMatch(tracked, /secrets\.yaml/);
  await new Promise((r) => setTimeout(r, 100));
  const n = notifications.filter((x) => /made changes/.test(x.body.title)).pop();
  assert.match(n.body.message, /Backup: Ask Claude/);
  k.ws.close();
});

test('protected change escalates to Alex, who approves it from the panel', async () => {
  const k = client(sam);
  await k.ready;
  await k.wait((m) => m.type === 'hello');
  k.send({ type: 'send', text: 'Fix the notification script' });
  const esc = await k.wait((m) => m.type === 'item' && m.item.role === 'escalation');
  await k.wait((m) => m.type === 'running' && m.running === false);
  assert.match(fs.readFileSync(path.join(configDir, 'scripts.yaml'), 'utf8'), /mode: single/, 'not edited yet');
  const n = notifications.find((x) => /needs approval/.test(x.body.title));
  assert.ok(n.body.push_actions.some((a) => a.action === `ASKCLAUDE_APPROVE_${esc.item.escId}`));

  const s = client(alex);
  await s.ready;
  const hello = await s.wait((m) => m.type === 'hello');
  assert.equal(hello.user.role, 'admin');
  assert.equal(hello.escalations.length, 1);
  s.send({ type: 'escalation', id: esc.item.escId, decision: 'allow' });

  await k.wait((m) => m.type === 'item_update' && m.item.role === 'escalation' && m.item.status === 'approved');
  await new Promise((r) => setTimeout(r, 300));
  await k.wait((m) => m.type === 'item' && m.item.role === 'changes' && /scripts\.yaml/.test(m.item.files));
  assert.match(fs.readFileSync(path.join(configDir, 'scripts.yaml'), 'utf8'), /mode: queued/, 'edited after approval');
  k.ws.close();
  s.ws.close();
});

test('secrets are refused', async () => {
  const s = client(alex);
  await s.ready;
  await s.wait((m) => m.type === 'hello');
  s.send({ type: 'send', text: 'read the secret file' });
  await s.wait((m) => m.type === 'running' && m.running === false);
  const tool = s.events.filter((m) => m.type === 'item_update' && m.item.role === 'tool').pop();
  assert.equal(tool.item.status, 'error');
  s.ws.close();
});

test('Sam cannot see Alex\'s chats; Alex sees hers', async () => {
  const k = client(sam);
  const s = client(alex);
  await Promise.all([k.ready, s.ready]);
  const kh = await k.wait((m) => m.type === 'hello');
  const sh = await s.wait((m) => m.type === 'hello');
  assert.ok(kh.chats.every((c) => c.mine));
  assert.ok(sh.chats.some((c) => !c.mine));
  k.ws.close();
  s.ws.close();
});

test('follow-up messages reuse the chat\'s Claude process', async () => {
  const { stats } = await import(process.env.ASK_CLAUDE_SDK);
  const s = client(alex);
  await s.ready;
  await s.wait((m) => m.type === 'hello');
  const finished = () => s.events.filter((m) => m.type === 'running' && m.running === false).length;
  s.send({ type: 'send', text: 'hi' });
  await s.wait((m) => m.type === 'running' && m.running === false);
  const started = stats.starts;
  s.send({ type: 'send', text: 'and again' });
  await s.wait(() => finished() === 2);
  assert.equal(stats.starts, started, 'no new process for the second message');
  const replies = s.events.filter((m) => m.type === 'item' && m.item.role === 'assistant');
  assert.equal(replies.length, 2);
  assert.ok(!s.events.some((m) => m.type === 'status' && m.text === 'Starting…' && s.events.indexOf(m) > s.events.findIndex((e) => e.type === 'running' && e.running === false)));
  s.ws.close();
});

test('old Ask Claude backups are removed by age and count; the newest and other backups stay', async () => {
  const { pruneSafetyBackups } = await import('../src/ha.js');
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
  const set = (...list) => backups.splice(0, backups.length, ...list);
  const ours = (slug, age) => ({ slug, name: `Ask Claude ${slug}`, date: day(age) });
  const slugs = () => backups.map((b) => b.slug);

  set(ours('a', 1), ours('b', 13), ours('stuck', 15), ours('c', 20), { slug: 'mine', name: 'core_2024.1', date: day(900) });
  assert.deepEqual(await pruneSafetyBackups(10, 14), ['Ask Claude c'], 'failed deletes are not reported as removed');
  assert.deepEqual(slugs(), ['a', 'b', 'stuck', 'mine']);

  set(ours('a', 30), ours('b', 40));
  await pruneSafetyBackups(10, 14);
  assert.deepEqual(slugs(), ['a'], 'newest is kept however old');

  set(ours('a', 1), ours('b', 2), ours('c', 300));
  await pruneSafetyBackups(2, 0);
  assert.deepEqual(slugs(), ['a', 'b'], 'count limit applies with the age limit off');
  set(ours('a', 1), ours('b', 300));
  await pruneSafetyBackups(10, 0);
  assert.deepEqual(slugs(), ['a', 'b'], '0 turns the age limit off');
});
