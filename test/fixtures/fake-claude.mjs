#!/usr/bin/env node
// Stand-in for `claude -p --input-format stream-json --output-format stream-json`.
// Behaviour is driven by keywords in the prompt:
//   SLOW  - work for ~1.5s, so tests can steer or cancel mid-turn
//   ASK   - end the turn with a NEEDS_INPUT question
//   FAIL  - end with an error result
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const resume = flag('--resume');
const sessionId = resume ?? randomUUID();
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

emit({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  model: flag('--model') ?? 'fake-default',
  permissionMode: flag('--permission-mode'),
  mcp_servers: args.includes('--strict-mcp-config') ? [] : [{ name: 'example-mcp', status: 'connected' }],
  cwd: process.cwd(),
  argv: args,
});

let busy = false;
let closed = false;
const injected = [];

process.on('SIGINT', () => {
  emit({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', session_id: sessionId, queued_turn_count: 0 });
  process.exit(0);
});

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const text = JSON.parse(line).message.content;
  if (busy) injected.push(text);
  else void run(text);
});
process.stdin.on('end', () => {
  closed = true;
  if (!busy) process.exit(0);
});

async function run(text) {
  busy = true;
  const toolId = `toolu_${randomUUID().slice(0, 8)}`;
  emit({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'git status' } }] } });
  emit({ type: 'user', session_id: sessionId, parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: toolId, content: 'clean', is_error: false }] } });
  if (text.includes('SLOW')) for (let i = 0; i < 15; i++) await sleep(100);

  const steer = injected.splice(0);
  let reply = `Done: ${text}`;
  if (steer.length) reply += ` | steered: ${steer.join(' / ')}`;
  if (resume) reply += ` | resumed ${resume}`;
  if (text.includes('ASK')) reply = 'NEEDS_INPUT: Which environment should I use?';

  if (text.includes('FAIL')) {
    emit({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'gave up', session_id: sessionId, queued_turn_count: 0 });
  } else {
    emit({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { content: [{ type: 'text', text: reply }] } });
    emit({
      type: 'result', subtype: 'success', is_error: false, result: reply, session_id: sessionId,
      total_cost_usd: 0.0012, duration_ms: 42, num_turns: 2, terminal_reason: 'completed', queued_turn_count: 0, permission_denials: [],
    });
  }
  busy = false;
  if (closed) process.exit(0);
}
