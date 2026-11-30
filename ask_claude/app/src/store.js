// Chat persistence: one JSON file per chat under /data/chats.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

const dir = path.join(config.dataDir, 'chats');
fs.mkdirSync(dir, { recursive: true });

const cache = new Map();

export function newId(prefix = '') {
  return prefix + crypto.randomBytes(6).toString('hex');
}

function file(id) {
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error('bad chat id');
  return path.join(dir, `${id}.json`);
}

export function createChat(user) {
  const chat = {
    id: newId('c'),
    title: 'New chat',
    ownerId: user.id,
    ownerName: user.displayName,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sessionId: null,
    items: [],
  };
  cache.set(chat.id, chat);
  saveChat(chat);
  return chat;
}

export function getChat(id) {
  if (cache.has(id)) return cache.get(id);
  try {
    const chat = JSON.parse(fs.readFileSync(file(id), 'utf8'));
    cache.set(id, chat);
    return chat;
  } catch {
    return null;
  }
}

export function saveChat(chat) {
  chat.updatedAt = new Date().toISOString();
  const tmp = `${file(chat.id)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(chat, null, 1));
  fs.renameSync(tmp, file(chat.id));
}

export function addItem(chat, item) {
  const full = { id: newId('i'), at: new Date().toISOString(), ...item };
  chat.items.push(full);
  return full;
}

export function listChats(user) {
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const chat = getChat(f.slice(0, -5));
    if (!chat) continue;
    if (!canSee(user, chat)) continue;
    out.push({
      id: chat.id,
      title: chat.title,
      ownerName: chat.ownerName,
      updatedAt: chat.updatedAt,
      mine: chat.ownerId === user.id,
    });
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 100);
}

/** Admins can see every chat (so they can review what was done); others see their own. */
export function canSee(user, chat) {
  return user.role === 'admin' || chat.ownerId === user.id;
}
