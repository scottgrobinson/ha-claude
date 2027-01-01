// Talks to Home Assistant Core and the Supervisor using the add-on's Supervisor token.
import WebSocket from 'ws';
import { config, log } from './config.js';

function headers() {
  return { Authorization: `Bearer ${config.supervisorToken}`, 'Content-Type': 'application/json' };
}

export async function supervisorGet(path) {
  const res = await fetch(`${config.supervisorUrl}${path}`, { headers: headers() });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  const body = await res.json();
  return body.data ?? body;
}

export async function callService(domain, service, data = {}) {
  const res = await fetch(`${config.supervisorUrl}/core/api/services/${domain}/${service}`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error(`service ${domain}.${service} -> ${res.status} ${await res.text()}`);
  return res.json().catch(() => null);
}

let selfInfo = null;
/** This add-on's own info (slug, ingress_url). Cached. */
export async function getSelfInfo() {
  if (selfInfo) return selfInfo;
  try {
    selfInfo = await supervisorGet('/addons/self/info');
  } catch (err) {
    log.warn('could not read add-on info:', err.message);
    selfInfo = {};
  }
  return selfInfo;
}

/**
 * Send a notification to the admin(s).
 * Works with notification scripts (fields: message, title, push_actions, ...)
 * and with plain notify.* services (actions go in data.actions).
 */
export async function notifyAdmin({ title, message, actions = [] }) {
  const svc = config.notifyService;
  if (!svc || !svc.includes('.')) {
    log.info('notify_service not set; skipping notification:', title);
    return false;
  }
  const [domain, service] = svc.split('.', 2);
  const info = await getSelfInfo();
  const openUrl = info.slug ? `/hassio/ingress/${info.slug}` : undefined;
  const allActions = [...actions];
  if (openUrl) allActions.push({ action: 'URI', title: 'Open Ask Claude', uri: openUrl });

  let data;
  if (domain === 'notify') {
    data = { title, message, data: { actions: allActions, url: openUrl, clickAction: openUrl } };
  } else {
    data = { ...config.notifyAdminData, title, message };
    if (allActions.length) data.push_actions = allActions;
  }
  try {
    await callService(domain, service, data);
    return true;
  } catch (err) {
    log.warn('notification failed:', err.message);
    // A script may not accept push_actions; retry once without them so the message still lands.
    if (data.push_actions) {
      delete data.push_actions;
      try {
        await callService(domain, service, data);
        return true;
      } catch (err2) {
        log.warn('notification retry failed:', err2.message);
      }
    }
    return false;
  }
}

/**
 * Subscribe to HA events over the Core websocket, reconnecting forever.
 * @param {string} eventType
 * @param {(data:any)=>void} onEvent
 */
export function subscribeEvents(eventType, onEvent) {
  let attempt = 0;
  let stopped = false;
  let ws;

  const connect = () => {
    if (stopped) return;
    ws = new WebSocket(config.coreWsUrl);
    let id = 1;
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: config.supervisorToken }));
      } else if (msg.type === 'auth_ok') {
        attempt = 0;
        ws.send(JSON.stringify({ id: id++, type: 'subscribe_events', event_type: eventType }));
        log.info(`listening for ${eventType} events`);
      } else if (msg.type === 'auth_invalid') {
        log.warn('Core websocket auth failed');
      } else if (msg.type === 'event' && msg.event?.event_type === eventType) {
        try {
          onEvent(msg.event.data);
        } catch (err) {
          log.warn('event handler error:', err.message);
        }
      }
    });
    ws.on('close', () => {
      if (stopped) return;
      const delay = Math.min(60000, 2000 * 2 ** attempt++);
      log.debug(`Core websocket closed; reconnecting in ${delay}ms`);
      setTimeout(connect, delay);
    });
    ws.on('error', (err) => log.debug('Core websocket error:', err.message));
  };

  connect();
  return () => {
    stopped = true;
    ws?.close();
  };
}

const BACKUP_PREFIX = 'Ask Claude';

/**
 * Take a partial backup of Home Assistant's config (including .storage, which git skips),
 * without the recorder database so it's quick. Resolves with { slug, name } or throws.
 */
export async function createSafetyBackup(reason) {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const name = `${BACKUP_PREFIX} ${stamp} – ${reason}`.slice(0, 120);
  const res = await fetch(`${config.supervisorUrl}/backups/new/partial`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ name, homeassistant: true, homeassistant_exclude_database: true }),
    signal: AbortSignal.timeout(15 * 60 * 1000),
  });
  if (!res.ok) throw new Error(`backup failed: ${res.status} ${await res.text()}`);
  const body = await res.json().catch(() => ({}));
  return { slug: body?.data?.slug || null, name };
}

/**
 * Remove Ask Claude's own backups beyond the newest `keep` or older than `maxAgeDays` (0 = no age limit).
 * The newest one always stays. Resolves with the names removed.
 */
export async function pruneSafetyBackups(keep = config.backupsToKeep, maxAgeDays = config.backupMaxAgeDays) {
  const removed = [];
  try {
    const data = await supervisorGet('/backups');
    const cutoff = maxAgeDays > 0 ? Date.now() - maxAgeDays * 86400000 : -Infinity;
    const old = (data.backups || [])
      .filter((b) => String(b.name || '').startsWith(BACKUP_PREFIX))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .filter((b, i) => i >= keep || (i > 0 && Date.parse(b.date) < cutoff));
    for (const b of old) {
      const res = await fetch(`${config.supervisorUrl}/backups/${b.slug}`, { method: 'DELETE', headers: headers() });
      if (!res.ok) {
        log.warn(`could not remove old backup ${b.name}: ${res.status}`);
        continue;
      }
      removed.push(b.name);
      log.info('removed old Ask Claude backup', b.name);
    }
  } catch (err) {
    log.warn('could not prune backups:', err.message);
  }
  return removed;
}
