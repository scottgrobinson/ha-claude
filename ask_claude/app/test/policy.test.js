import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, classifyBash, approverFor, callKey } from '../src/policy.js';

const cfg = {
  protectedEntities: ['script.notify_household', 'script.critical_alert'],
  protectedKeywords: ['smoke', 'leak', 'doorbell', 'critical'],
};
const tier = (name, input) => classify(name, input, cfg).tier;

test('built-in read tools run freely', () => {
  assert.equal(tier('Read', { file_path: '/config/automations.yaml' }), 'read');
  assert.equal(tier('Grep', { pattern: 'light', path: '/config' }), 'read');
  assert.equal(tier('WebSearch', { query: 'zwave js 2026.11 bug' }), 'read');
});

test('secrets and tokens are denied everywhere', () => {
  assert.equal(tier('Read', { file_path: '/config/secrets.yaml' }), 'deny');
  assert.equal(tier('Read', { file_path: '/config/.storage/auth' }), 'deny');
  assert.equal(tier('Read', { file_path: '/data/options.json' }), 'deny');
  assert.equal(tier('Bash', { command: 'cat /config/secrets.yaml' }), 'deny');
  assert.equal(tier('Bash', { command: 'printenv' }), 'deny');
  assert.equal(tier('Bash', { command: 'env | grep TOKEN' }), 'deny');
  assert.equal(tier('Bash', { command: 'echo $SUPERVISOR_TOKEN' }), 'deny');
  assert.equal(tier('Bash', { command: 'cat /proc/1/environ' }), 'deny');
  assert.equal(tier('Edit', { file_path: '/config/secrets.yaml', old_string: 'a', new_string: 'b' }), 'deny');
});

test('file edits need an admin; outside /config is denied; /tmp is scratch', () => {
  assert.equal(tier('Edit', { file_path: '/config/automations.yaml', old_string: 'a', new_string: 'b' }), 'change');
  assert.equal(tier('Write', { file_path: '/etc/passwd', content: '' }), 'deny');
  assert.equal(tier('Write', { file_path: '/tmp/x.txt', content: 'hi' }), 'read');
});

test('read-only shell commands', () => {
  assert.equal(classifyBash({ command: 'ls -la /config' }).tier, 'read');
  assert.equal(classifyBash({ command: 'grep -n alias /config/automations.yaml | head -20' }).tier, 'read');
  assert.equal(classifyBash({ command: 'git -C /config log --oneline -5' }).tier, 'read');
  assert.equal(classifyBash({ command: 'git -C /config revert HEAD' }).tier, 'change');
  assert.equal(classifyBash({ command: 'git log --oneline -5' }).tier, 'read');
  assert.equal(classifyBash({ command: 'tail -n 50 /config/home-assistant.log 2>&1' }).tier, 'read');
});

test('shell commands that write or chain need an admin', () => {
  assert.equal(classifyBash({ command: 'echo hi > /config/x.yaml' }).tier, 'change');
  assert.equal(classifyBash({ command: 'ls && rm -rf /config/www' }).tier, 'change');
  assert.equal(classifyBash({ command: 'rm /config/x' }).tier, 'change');
  assert.equal(classifyBash({ command: 'find /config -name "*.bak" -delete' }).tier, 'change');
  assert.equal(classifyBash({ command: 'sed -i s/a/b/ /config/x.yaml' }).tier, 'change');
  assert.equal(classifyBash({ command: 'ls $(cat /x)' }).tier, 'change');
});

test('Supervisor curl: GETs read, restarts are actions, others change', () => {
  const H = '-H "Authorization: Bearer $SUPERVISOR_TOKEN"';
  assert.equal(classifyBash({ command: `curl -s ${H} http://supervisor/core/logs | tail -n 200` }).tier, 'read');
  assert.equal(classifyBash({ command: `curl -s ${H} http://supervisor/addons | jq '.data.addons[] | {slug,name,state}'` }).tier, 'read');
  assert.equal(classifyBash({ command: `curl -s -X POST ${H} http://supervisor/addons/45df7312_zigbee2mqtt/restart` }).tier, 'action');
  assert.equal(classifyBash({ command: `curl -s -X POST ${H} http://supervisor/core/check` }).tier, 'action');
  assert.equal(classifyBash({ command: `curl -s -X POST ${H} http://supervisor/core/restart` }).tier, 'action');
  assert.equal(classifyBash({ command: `curl -s -X POST ${H} http://supervisor/addons/x/uninstall` }).tier, 'change');
  assert.equal(classifyBash({ command: `curl -s -X POST ${H} -d '{}' http://supervisor/backups/x/restore/full` }).tier, 'change');
  assert.equal(classifyBash({ command: `curl -s ${H} http://supervisor/core/logs > /config/x` }).tier, 'change');
});

test('read-only compound commands run without asking', () => {
  const H = '-H "Authorization: Bearer $SUPERVISOR_TOKEN"';
  const a = `curl -s ${H} http://supervisor/addons | jq -c '.data.addons[] | {slug,name,state}'; curl -s ${H} http://supervisor/core/logs | tail -n 60`;
  assert.equal(classifyBash({ command: a }).tier, 'read');
  const b = `for s in a0d7b954_zwavejs2mqtt 45df7312_zigbee2mqtt; do echo "=== $s"; curl -s ${H} http://supervisor/addons/$s/logs | tail -n 30; done; echo "=== usb"; ls -l /dev/serial/by-id 2>&1; curl -s ${H} http://supervisor/hardware/info | jq -c '.data.devices[]? | select(.subsystem=="tty") | {name,by_id}'`;
  assert.equal(classifyBash({ command: b }).tier, 'read');
  assert.equal(classifyBash({ command: 'ls /config 2>/dev/null && grep -c alias /config/automations.yaml' }).tier, 'read');
  assert.equal(classifyBash({ command: "jq '.data | select(.a > 1)' /tmp/x.json" }).tier, 'read');
  assert.equal(classifyBash({ command: 'sed -n 1,40p /config/configuration.yaml' }).tier, 'read');
});

test('compound commands take the most serious part', () => {
  const H = '-H "Authorization: Bearer $SUPERVISOR_TOKEN"';
  assert.equal(classifyBash({ command: `curl -s ${H} http://supervisor/addons/x/logs | tail; curl -s -X POST ${H} http://supervisor/addons/x/restart` }).tier, 'action');
  assert.equal(classifyBash({ command: `for f in a b; do rm /config/$f; done` }).tier, 'change');
  assert.equal(classifyBash({ command: 'ls; echo hi > /config/x' }).tier, 'change');
  assert.equal(classifyBash({ command: 'sed -i s/a/b/ /config/x.yaml' }).tier, 'change');
  assert.equal(classifyBash({ command: 'curl -s https://example.com -o /config/www/x' }).tier, 'change');
  assert.equal(classifyBash({ command: 'echo $(cat /x)' }).tier, 'change');
  assert.equal(classifyBash({ command: 'ls; printenv' }).tier, 'deny');
});

test('ha-mcp tools', () => {
  assert.equal(tier('mcp__ha__ha_get_automation_traces', { automation_id: 'automation.x' }), 'read');
  assert.equal(tier('mcp__ha__ha_search', { query: 'light' }), 'read');
  assert.equal(tier('mcp__ha__ha_config_get_automation', { identifier: 'x' }), 'read');
  assert.equal(tier('mcp__ha__ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.kitchen' }), 'action');
  assert.equal(tier('mcp__ha__ha_call_service', { domain: 'hassio', service: 'addon_stop' }), 'change');
  assert.equal(tier('mcp__ha__ha_call_service', { domain: 'automation', service: 'turn_off', entity_id: 'automation.x' }), 'change');
  assert.equal(tier('mcp__ha__ha_restart', {}), 'action');
  assert.equal(tier('mcp__ha__ha_manage_app', { action: 'restart', slug: 'z2m' }), 'action');
  assert.equal(tier('mcp__ha__ha_manage_app', { action: 'uninstall', slug: 'z2m' }), 'change');
  assert.equal(tier('mcp__ha__ha_manage_backup', { action: 'list' }), 'read');
  assert.equal(tier('mcp__ha__ha_manage_app', { slug: 'z2m', path: '/api/health' }), 'read');
  assert.equal(tier('mcp__ha__ha_manage_app', { slug: 'z2m', path: '/api/x', method: 'POST', body: {} }), 'change');
  assert.equal(tier('mcp__ha__ha_manage_app', { slug: 'z2m', options: { a: 1 } }), 'change');
  assert.equal(tier('mcp__ha__ha_manage_app', { action: 'update', slug: 'z2m' }), 'change');
  assert.equal(tier('mcp__ha__ha_manage_updates', {}), 'read');
  assert.equal(tier('mcp__ha__ha_manage_updates', { action: 'install', entity_ids: ['update.x'] }), 'change');
  assert.equal(tier('mcp__ha__ha_manage_backup', { action: 'create' }), 'action');
  assert.equal(tier('mcp__ha__ha_manage_backup', { action: 'restore', backup_id: 'x' }), 'change');
  assert.equal(tier('mcp__ha__ha_config_set_automation', { config: {} }), 'change');
  assert.equal(tier('mcp__ha__ha_remove_entity', { entity_id: 'x' }), 'change');
  assert.equal(tier('mcp__other__thing', {}), 'change');
});

test('protected entities/keywords raise actions to change, but not reads', () => {
  const r = classify('mcp__ha__ha_call_service', { domain: 'script', service: 'turn_on', entity_id: 'script.notify_household' }, cfg);
  assert.equal(r.tier, 'change');
  assert.equal(r.protected, 'script.notify_household');
  assert.equal(tier('mcp__ha__ha_call_service', { domain: 'switch', service: 'turn_off', entity_id: 'switch.kitchen_leak_valve' }), 'change');
  assert.equal(tier('mcp__ha__ha_get_state', { entity_id: 'binary_sensor.kitchen_leak' }), 'read');
  const yaml = classify('Edit', { file_path: '/config/scripts.yaml', old_string: 'notify_household:\n  mode: single', new_string: 'x' }, cfg);
  assert.equal(yaml.protected, 'script.notify_household');
});

test('approver rules', () => {
  assert.equal(approverFor('read', 'guarded'), 'none');
  assert.equal(approverFor('action', 'guarded'), 'self');
  assert.equal(approverFor('change', 'guarded'), 'admin');
  assert.equal(approverFor('change', 'guarded', { everyoneCanApproveChanges: true }), 'self');
  assert.equal(approverFor('change', 'guarded', { everyoneCanApproveChanges: true, isProtected: true }), 'admin');
  assert.equal(approverFor('change', 'admin', { isProtected: true }), 'self');
  assert.equal(approverFor('change', 'admin'), 'self');
  assert.equal(approverFor('deny', 'admin'), 'nobody');
});

test('callKey ignores key order', () => {
  assert.equal(callKey('X', { a: 1, b: { c: 2, d: 3 } }), callKey('X', { b: { d: 3, c: 2 }, a: 1 }));
});

test('AskUserQuestion is refused so Claude asks in plain text', () => {
  const r = classify('AskUserQuestion', { questions: [{ question: 'Which?' }] }, cfg);
  assert.equal(r.tier, 'deny');
  assert.match(r.reason, /plain text/);
});

test('looking around after cd is still read-only', () => {
  assert.equal(classifyBash({ command: 'cd /config; grep -niE "blind|cover\\." automations.yaml | head -50' }).tier, 'read');
  assert.equal(classifyBash({ command: 'cd /config/zigbee2mqtt/log && ls' }).tier, 'read');
  assert.equal(classifyBash({ command: 'cd /config && rm automations.yaml' }).tier, 'change');
  for (const dir of ['/data', '/data/home', '/config/.storage', '/config/../data', '..', '~', '$HOME', '/', '/configs', '-']) {
    assert.equal(classifyBash({ command: `cd ${dir}; cat x` }).tier, 'change', dir);
  }
});

test('secrets are denied without a leading path too', () => {
  for (const command of ['cat secrets.yaml', 'cd /config; cat secrets.yaml', 'cat "secrets.yaml"', 'cat .storage/auth', 'ls .ssh/', 'cat .cloud/x']) {
    assert.equal(tier('Bash', { command }), 'deny', command);
  }
  assert.notEqual(tier('Bash', { command: 'cat /config/my_secrets.yaml' }), 'deny');
});
