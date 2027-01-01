// Decides how much approval each tool call needs.
//
// Tiers:
//   read    - looks only; runs without asking anyone
//   action  - an operational fix (restart, reload, run a service); the person chatting approves it
//   change  - alters configuration (YAML, automations, helpers, installs, restores); an admin must approve it
//   deny    - never allowed (secrets, tokens, anything outside the allowed folders)
//
// A non-read call that touches a protected entity or keyword is always raised to "change".

const READ_BUILTIN = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite', 'WebSearch', 'WebFetch',
  'Task', 'Agent', 'ExitPlanMode', 'ListMcpResourcesTool', 'ReadMcpResourceTool',
  'ToolSearch', 'Skill', 'BashOutput', 'TaskOutput',
]);
const EDIT_BUILTIN = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// Paths nobody (not even Claude acting for an admin) may read or write.
const SECRET_PATTERNS = [
  /(^|[^\w.-])secrets\.yaml\b/i,
  /(^|[^\w.-])\.storage\/(auth|auth_provider\.[^/]*|onboarding|core\.uuid|cloud|http\.auth|application_credentials)\b/i,
  /(^|[^\w.-])\.cloud\//i,
  /\/data\/options\.json\b/i,
  /\/data\/home\/\.claude\/\.credentials/i,
  /\/data\/fallback-sessions/i,
  /\/proc\/[^\s/]+\/environ/i,
  /(^|[^\w.-])\.ssh\//i,
];

// Read-only shell commands. A command is "read" only if every pipeline stage is one of these
// and it contains no redirection, chaining or substitution.
const READ_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'egrep', 'find', 'wc', 'sort', 'uniq', 'cut', 'jq',
  'stat', 'file', 'du', 'df', 'date', 'pwd', 'echo', 'which', 'diff', 'tree', 'less', 'awk',
  'uptime', 'free', 'ps', 'whoami', 'hostname', 'yq', 'basename', 'dirname', 'realpath',
]);
// Folders a read-only command may cd into. Not /data or hidden folders: the secret patterns match on
// paths, so a bare file name read from inside one of those would slip past them.
const SAFE_CD = /^cd\s+\/(config|share|backup)(\/\w[\w.-]*)*\/?$/;
const READ_GIT = new Set(['status', 'log', 'diff', 'show', 'blame', 'branch', 'rev-parse', 'ls-files']);

// MCP (ha-mcp) tools. Matching is on the bare tool name, e.g. "ha_get_state".
const MCP_READ_PREFIXES = ['ha_get_', 'ha_list_', 'ha_config_get_', 'ha_config_list_'];
const MCP_READ_EXACT = new Set(['ha_search', 'ha_eval_template']);
const MCP_ACTION_EXACT = new Set([
  'ha_call_service', 'ha_bulk_control', 'ha_restart', 'ha_reload_core',
  'ha_set_todo_item', 'ha_remove_todo_item', 'ha_config_set_calendar_event',
]);
// For the ha_manage_* tools the "action" argument decides.
const MANAGE_READ_ACTIONS = /^(list|get|view|diff|info|status|search|logs?|stats|show|describe|available|repositories)(_|$)|^check_updates$/i;
const MANAGE_ACTION_ACTIONS = {
  ha_manage_app: /^(restart|start|rebuild)$/i,
  ha_manage_backup: /^(create|create_partial|new)$/i,
};
// Services that change system state in ways that need an admin even though they're "just a service call".
const ADMIN_SERVICE_DOMAINS = new Set(['hassio', 'recorder', 'system_log', 'logger', 'backup', 'update', 'homeassistant_alerts']);
const ADMIN_SERVICES = new Set([
  'homeassistant.stop', 'homeassistant.set_location', 'homeassistant.update_entity_disabled',
  'automation.turn_off', 'script.turn_off', 'input_boolean.turn_off', // can silence alerts; raise to admin
]);

function stringify(input) {
  try {
    return JSON.stringify(input ?? {});
  } catch {
    return String(input);
  }
}

export function touchesSecrets(text) {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

function isTokenLeak(cmd) {
  // Reading the environment or printing tokens. Using $SUPERVISOR_TOKEN inside curl is fine.
  if (/(^|[\s;|&(])(env|printenv|export|set)(\s|$)/.test(cmd)) return true;
  if (/(echo|printf|cat\s*<<<)[^|;&]*\$\{?(SUPERVISOR_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|HASSIO_TOKEN)/.test(cmd)) return true;
  if (/\$\{?(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)/.test(cmd)) return true;
  return false;
}

function protectedHit(text, cfg) {
  const lower = text.toLowerCase();
  for (const e of cfg.protectedEntities || []) {
    if (!e) continue;
    // Match the full entity id, or its object id (how it appears as a key in scripts.yaml etc).
    const objectId = e.includes('.') ? e.split('.').slice(1).join('.') : e;
    if (lower.includes(e) || (objectId.length >= 6 && lower.includes(objectId))) return e;
  }
  for (const k of cfg.protectedKeywords || []) if (k && lower.includes(k)) return k;
  return null;
}

function classifyEdit(input, cfg) {
  const configRoot = `${(cfg.configDir || '/config').replace(/\/$/, '')}/`;
  const ALLOWED_WRITE_ROOTS = [configRoot, '/share/', '/tmp/'];
  const p = String(input?.file_path || input?.notebook_path || input?.path || '');
  if (!p) return { tier: 'change', summary: 'Edit a file' };
  if (p.startsWith('/tmp/')) return { tier: 'read', summary: `Write scratch file ${p}` };
  if (!ALLOWED_WRITE_ROOTS.some((r) => p.startsWith(r))) {
    return { tier: 'deny', reason: `Files outside /config and /share can't be changed (${p}).` };
  }
  return { tier: 'change', summary: `Edit ${p.startsWith(configRoot) ? p.slice(configRoot.length) : p}` };
}

function classifySupervisorCurl(cmd) {
  // curl to the Supervisor API. GETs are reads; a few POSTs are operational fixes.
  const isWrite = /\s-X\s*(POST|PUT|DELETE|PATCH)\b|\s--request\s+(POST|PUT|DELETE|PATCH)\b|\s(-d|--data[\w-]*)\s/i.test(cmd);
  if (!isWrite) return { tier: 'read', summary: 'Read from the Supervisor' };
  const url = (cmd.match(/https?:\/\/supervisor\/[^\s'"]*/) || [''])[0];
  if (/\/addons\/[^/]+\/(restart|start)$/.test(url)) return { tier: 'action', summary: `Restart add-on ${url.split('/')[4]}` };
  if (/\/core\/(restart|check)$/.test(url)) return { tier: 'action', summary: url.endsWith('check') ? 'Check HA configuration' : 'Restart Home Assistant' };
  if (/\/core\/(start)$/.test(url)) return { tier: 'action', summary: 'Start Home Assistant' };
  if (/\/backups\/new\/(full|partial)$/.test(url)) return { tier: 'action', summary: 'Take a backup' };
  return { tier: 'change', summary: `Supervisor request: ${url || 'unknown'}` };
}

/** Split on unquoted single pipes (not ||). */
function splitPipeline(cmd) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '|' && cmd[i + 1] !== '|' && cmd[i - 1] !== '|') {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** Split a shell command on top-level ; && || and newlines (not inside quotes). */
function splitStatements(cmd) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ';' || ch === '\n') {
      parts.push(cur);
      cur = '';
    } else if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
      parts.push(cur);
      cur = '';
      i++;
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

const RANK = { read: 0, action: 1, change: 2, deny: 3 };

/** Classify one simple statement (a pipeline with no ; && ||). */
function classifyStatement(stmt) {
  // Shell control words around a real command.
  if (/^(done|fi|else|esac|\{|\})$/.test(stmt)) return { tier: 'read' };
  if (/^for\s+\w+\s+in\b/.test(stmt) && !/\$\(|`/.test(stmt)) return { tier: 'read' };
  const m = /^(do|then|else|if|while|until|!)\s+(.*)$/s.exec(stmt);
  if (m) return classifyStatement(m[2].trim());

  // Harmless redirections; anything else that redirects output writes a file.
  const cleaned = stmt
    .replace(/\s\d?>&\d/g, ' ')
    .replace(/\s\d?>{1,2}\s*\/dev\/null\b/g, ' ')
    .replace(/\s&>\s*\/dev\/null\b/g, ' ');
  if (/`|\$\(|<\(|\btee\b|\bxargs\b|-exec\b|-delete\b/.test(cleaned)) return { tier: 'change' };
  if (/(^|[^<>"'])>{1,2}/.test(cleaned.replace(/"[^"]*"|'[^']*'/g, ''))) return { tier: 'change' };

  if (SAFE_CD.test(cleaned.trim())) return { tier: 'read' };

  const [first, ...rest] = splitPipeline(cleaned);
  const pipesOk = rest.every((stage) => isReadStage(stage));
  if (!pipesOk) return { tier: 'change' };

  if (/^curl\b/.test(first)) {
    if (/https?:\/\/supervisor\//.test(first)) return classifySupervisorCurl(first);
    const isWrite = /\s-X\s*(POST|PUT|DELETE|PATCH)\b|\s--request\s+(POST|PUT|DELETE|PATCH)\b|\s(-d|--data[\w-]*|-F|--form|-T|--upload-file|-o|--output|-O)\b/i.test(first);
    return isWrite ? { tier: 'change' } : { tier: 'read', summary: 'Fetch a web page' };
  }
  return isReadStage(first) ? { tier: 'read' } : { tier: 'change' };
}

function isReadStage(stage) {
  const [bin, sub] = stage.replace(/^git\s+-C\s+\S+/, 'git').split(/\s+/);
  if (bin === 'git') return READ_GIT.has(sub);
  if (bin === 'find' && /-(delete|exec|ok|fprint)/.test(stage)) return false;
  if (bin === 'awk' && /system\(|>/.test(stage)) return false;
  if (bin === 'sed' && !/\s-i\b|\s--in-place/.test(stage) && /^sed\s+-n\b/.test(stage)) return true;
  return READ_COMMANDS.has(bin);
}

export function classifyBash(input) {
  const cmd = String(input?.command || '').trim();
  if (!cmd) return { tier: 'deny', reason: 'Empty command.' };
  if (isTokenLeak(cmd)) return { tier: 'deny', reason: 'Commands that print tokens or the environment are not allowed.' };

  let worst = { tier: 'read' };
  for (const stmt of splitStatements(cmd)) {
    const r = classifyStatement(stmt);
    if (RANK[r.tier] > RANK[worst.tier]) worst = r;
  }
  if (worst.tier === 'read') return { tier: 'read', summary: `Run: ${cmd.slice(0, 80)}` };
  if (worst.tier === 'action') return worst;
  return { tier: 'change', summary: `Run command: ${cmd.slice(0, 120)}` };
}

function classifyMcp(name, input) {
  if (MCP_READ_EXACT.has(name) || MCP_READ_PREFIXES.some((p) => name.startsWith(p))) {
    return { tier: 'read', summary: name };
  }
  if (name === 'ha_call_service') {
    const svc = `${input?.domain || ''}.${input?.service || ''}`.toLowerCase();
    if (ADMIN_SERVICE_DOMAINS.has(String(input?.domain || '').toLowerCase()) || ADMIN_SERVICES.has(svc)) {
      return { tier: 'change', summary: `Run ${svc}` };
    }
    return { tier: 'action', summary: `Run ${svc}${input?.entity_id ? ` on ${input.entity_id}` : ''}` };
  }
  if (MCP_ACTION_EXACT.has(name)) return { tier: 'action', summary: name.replace(/^ha_/, '').replace(/_/g, ' ') };
  if (name === 'ha_manage_app' && !input?.action && input?.path && String(input?.method || 'GET').toUpperCase() === 'GET'
      && !input?.array_patch) {
    return { tier: 'read', summary: `Read ${input.slug || 'app'} ${input.path}` };
  }
  if (name === 'ha_manage_updates' && !input?.action) return { tier: 'read', summary: 'List updates' };
  if (name.startsWith('ha_manage_')) {
    const action = String(input?.action || input?.operation || '');
    if (MANAGE_READ_ACTIONS.test(action)) return { tier: 'read', summary: `${name} ${action}` };
    const actionRe = MANAGE_ACTION_ACTIONS[name];
    if (actionRe && actionRe.test(action)) {
      const target = input?.slug || input?.name || '';
      return { tier: 'action', summary: `${action} ${name.replace('ha_manage_', '')} ${target}`.trim() };
    }
    return { tier: 'change', summary: `${name.replace('ha_manage_', 'manage ')} ${action}`.trim() };
  }
  return { tier: 'change', summary: name.replace(/^ha_/, '').replace(/_/g, ' ') };
}

/**
 * @param {string} toolName e.g. "Read", "Bash", "mcp__ha__ha_get_state"
 * @param {object} input tool input
 * @param {{protectedEntities:string[], protectedKeywords:string[]}} cfg
 * @returns {{tier:'read'|'action'|'change'|'deny', summary?:string, reason?:string, protected?:string}}
 */
export function classify(toolName, input, cfg) {
  const text = stringify(input);
  if (touchesSecrets(text)) {
    return { tier: 'deny', reason: 'Secrets, tokens and login data are off-limits.' };
  }

  let result;
  if (toolName === 'AskUserQuestion') {
    // The chat has no way to show these; Claude asks in its reply instead and the person answers by typing.
    return { tier: 'deny', reason: 'Questions can\'t be shown here. Ask in your reply as plain text instead, then stop and wait for the answer.' };
  }

  if (READ_BUILTIN.has(toolName)) {
    result = { tier: 'read', summary: toolName };
  } else if (EDIT_BUILTIN.has(toolName)) {
    result = classifyEdit(input, cfg);
  } else if (toolName === 'Bash') {
    result = classifyBash(input);
  } else if (toolName === 'KillShell' || toolName === 'KillBash' || toolName === 'TaskStop') {
    result = { tier: 'read', summary: 'Stop a background command' };
  } else if (toolName.startsWith('mcp__ha__')) {
    result = classifyMcp(toolName.slice('mcp__ha__'.length), input);
  } else if (toolName.startsWith('mcp__')) {
    result = { tier: 'change', summary: toolName };
  } else {
    result = { tier: 'change', summary: toolName };
  }

  if (result.tier === 'action' || result.tier === 'change') {
    const hit = protectedHit(text, cfg);
    if (hit) return { ...result, tier: 'change', protected: hit };
  }
  return result;
}

/** Stable key for "this exact call" so an admin approval can be matched when Claude retries it. */
export function callKey(toolName, input) {
  const sortKeys = (v) => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v && typeof v === 'object') {
      return Object.keys(v).sort().reduce((o, k) => ((o[k] = sortKeys(v[k])), o), {});
    }
    return v;
  };
  return `${toolName}:${JSON.stringify(sortKeys(input ?? {}))}`;
}

/**
 * Who may approve this call for this user.
 * @param {string} tier
 * @param {'admin'|'guarded'} role
 * @param {{everyoneCanApproveChanges?: boolean, isProtected?: boolean}} [opts]
 */
export function approverFor(tier, role, opts = {}) {
  if (tier === 'read') return 'none';
  if (tier === 'deny') return 'nobody';
  if (role === 'admin') return 'self';
  if (opts.isProtected) return 'admin';
  if (tier === 'action') return 'self';
  return opts.everyoneCanApproveChanges ? 'self' : 'admin';
}
