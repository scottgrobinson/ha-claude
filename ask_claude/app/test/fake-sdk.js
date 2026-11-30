// A stand-in for the Agent SDK's query() that drives hooks and canUseTool like the real CLI does.
import fs from 'node:fs';

let n = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DELAY = Number(process.env.FAKE_DELAY || 0);
const sessionId = 'sess-fake';

async function gate(options, toolName, input) {
  for (const m of options.hooks?.PreToolUse || []) {
    for (const h of m.hooks) {
      const out = await h({ hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: input, tool_use_id: `t${n}` }, `t${n}`, {});
      const d = out?.hookSpecificOutput?.permissionDecision;
      if (d === 'deny') return { ok: false, message: out.hookSpecificOutput.permissionDecisionReason };
      if (d === 'allow') return { ok: true };
    }
  }
  const r = await options.canUseTool(toolName, input, { signal: options.abortController.signal });
  return r.behavior === 'allow' ? { ok: true } : { ok: false, message: r.message };
}

async function* useTool(options, toolName, input, run) {
  const id = `t${++n}`;
  yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id, name: toolName, input }] } };
  if (DELAY) await sleep(DELAY);
  const g = await gate(options, toolName, input);
  let text = g.message || 'ok';
  if (g.ok && run) text = await run();
  yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !g.ok, content: text }] } };
  if (g.ok) {
    for (const m of options.hooks?.PostToolUse || []) for (const h of m.hooks) await h({ hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: input });
  }
  return g;
}

const say = (text) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text }] } });

// How many Claude processes the add-on has started (tests check that a chat reuses its process).
export const stats = { starts: 0 };

// Like the real SDK: prompt is a string or a stream of user messages; one result per message.
export async function* query({ prompt, options }) {
  stats.starts++;
  if (DELAY) await sleep(DELAY);
  yield { type: 'system', subtype: 'init', session_id: sessionId, mcp_servers: [{ name: 'ha', status: 'connected' }] };
  const messages = typeof prompt === 'string' ? [prompt] : prompt;
  for await (const m of messages) yield* respond(typeof m === 'string' ? m : m.message.content, options);
}

async function* respond(prompt, options) {
  yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Looking' } } };

  if (/zigbee/i.test(prompt)) {
    yield* useTool(options, 'mcp__ha__ha_get_app', { slug: '45df7312_zigbee2mqtt' });
    yield say('Zigbee2MQTT has crashed. I will restart it.');
    yield* useTool(options, 'mcp__ha__ha_manage_app', { action: 'restart', slug: '45df7312_zigbee2mqtt' });
    yield say('Restarted.');
  } else if (/notification script/i.test(prompt) || (/approved/i.test(prompt) && /scripts\.yaml/.test(prompt))) {
    const input = { file_path: `${options.cwd}/scripts.yaml`, old_string: 'notify_household:\n  mode: single', new_string: 'notify_household:\n  mode: queued' };
    yield say('The notification script should queue messages.');
    yield* useTool(options, 'Edit', input, async () => {
      const p = input.file_path;
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(input.old_string, input.new_string));
      return 'edited';
    });
    yield say(/approved/i.test(prompt) ? 'Done — the change is in.' : 'I have asked Alex.');
  } else if (/automation/i.test(prompt)) {
    const input = { file_path: `${options.cwd}/automations.yaml`, old_string: 'mode: single', new_string: 'mode: restart' };
    yield say('The automation needs its mode changed.');
    yield* useTool(options, 'Edit', input, async () => {
      const p = input.file_path;
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(input.old_string, input.new_string));
      return 'edited';
    });
    yield say('Fixed.');
  } else if (/secret/i.test(prompt)) {
    yield* useTool(options, 'Read', { file_path: `${options.cwd}/secrets.yaml` });
    yield say('I cannot read secrets.');
  } else {
    yield say('Hello!');
  }
  yield { type: 'result', subtype: 'success', total_cost_usd: 0.01 };
}
