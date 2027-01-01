// Loads add-on options and environment. Everything else imports from here.
import fs from 'node:fs';
import path from 'node:path';

const OPTIONS_PATH = process.env.OPTIONS_PATH || '/data/options.json';
const DEFAULTS = {
  auth_mode: 'subscription',
  model: '',
  admins: [],
  notify_service: '',
  notify_admin_data: '',
  protected_entities: [],
  protected_keywords: [],
  everyone_can_approve_changes: true,
  backup_before_changes: true,
  backups_to_keep: 10,
  backup_max_age_days: 14,
  prestart_claude: false,
  git_checkpoints: true,
  fallback_password: '',
  log_level: 'info',
};

function loadOptions() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(OPTIONS_PATH, 'utf8')) };
  } catch (err) {
    console.warn(`[ask_claude] could not read ${OPTIONS_PATH} (${err.message}); using defaults`);
    return { ...DEFAULTS };
  }
}

function parseJsonObject(text) {
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    console.warn('[ask_claude] notify_admin_data is not valid JSON; ignoring it');
    return {};
  }
}

const options = loadOptions();

export const config = {
  options,
  dataDir: process.env.DATA_DIR || '/data',
  configDir: process.env.HA_CONFIG_DIR || '/config',
  supervisorToken: process.env.SUPERVISOR_TOKEN || '',
  supervisorUrl: process.env.SUPERVISOR_URL || 'http://supervisor',
  coreWsUrl: process.env.CORE_WS_URL || 'ws://supervisor/core/websocket',
  ingressPort: Number(process.env.INGRESS_PORT || 8099),
  fallbackPort: Number(process.env.FALLBACK_PORT || 8098),
  // Only the Supervisor's ingress proxy may talk to the ingress port.
  ingressProxyIps: (process.env.INGRESS_PROXY_IPS || '172.30.32.2').split(',').map((s) => s.trim()),
  adminDisplayNames: (options.admins || []).map((a) => String(a).trim()).filter(Boolean)
    .map((a) => a.charAt(0).toUpperCase() + a.slice(1)),
  admins: (options.admins || []).map((a) => String(a).trim().toLowerCase()).filter(Boolean),
  notifyService: options.notify_service || '',
  notifyAdminData: parseJsonObject(options.notify_admin_data),
  protectedEntities: (options.protected_entities || []).map((s) => String(s).toLowerCase()),
  protectedKeywords: (options.protected_keywords || []).map((s) => String(s).toLowerCase()),
  gitCheckpoints: options.git_checkpoints !== false,
  everyoneCanApproveChanges: options.everyone_can_approve_changes !== false,
  backupBeforeChanges: options.backup_before_changes !== false,
  prewarm: options.prestart_claude === true,
  backupsToKeep: Number(options.backups_to_keep) || 10,
  backupMaxAgeDays: Number(options.backup_max_age_days ?? 14), // 0 = no age limit
  fallbackPassword: options.fallback_password || '',
  model: options.model || undefined,
  publicDir: path.resolve(path.dirname(new URL(import.meta.url).pathname), '../public'),
};

const LEVELS = { debug: 10, info: 20, warning: 30, error: 40 };
const threshold = LEVELS[options.log_level] ?? 20;
export const log = {
  debug: (...a) => threshold <= 10 && console.log('[debug]', ...a),
  info: (...a) => threshold <= 20 && console.log('[info]', ...a),
  warn: (...a) => threshold <= 30 && console.warn('[warn]', ...a),
  error: (...a) => console.error('[error]', ...a),
};
