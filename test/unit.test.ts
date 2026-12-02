import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { inSubnet, ipToInt, isAllowedPeer, type LanInterface } from '../src/shared/net.js';
import { decodePairing, encodePairing } from '../src/shared/pairing.js';
import { extractNeedsInput, mapClaudeEvent, summarizeTool, type Progress } from '../src/worker/event-map.js';
import { Slots } from '../src/worker/queue.js';
import { buildClaudeArgs, workerEnv } from '../src/worker/claude-session.js';

const lan: LanInterface = { name: 'en0', address: '192.168.1.50', netmask: '255.255.255.0', cidr: '192.168.1.0/24' };

describe('LAN guard', () => {
  it('parses IPv4', () => {
    expect(ipToInt('192.168.1.50')).toBe(0xc0a80132);
    expect(() => ipToInt('300.1.1.1')).toThrow();
  });

  it('accepts peers on the same subnet and this machine', () => {
    expect(isAllowedPeer('192.168.1.30', lan)).toBe(true);
    expect(isAllowedPeer('::ffff:192.168.1.254', lan)).toBe(true);
    expect(isAllowedPeer('192.168.1.50', lan)).toBe(true);
  });

  it('rejects VPN, other subnets, IPv6 and garbage', () => {
    expect(isAllowedPeer('10.8.0.2', lan)).toBe(false);
    expect(isAllowedPeer('192.168.2.30', lan)).toBe(false);
    expect(isAllowedPeer('8.8.8.8', lan)).toBe(false);
    expect(isAllowedPeer('fe80::1', lan)).toBe(false);
    expect(isAllowedPeer(undefined, lan)).toBe(false);
    expect(inSubnet('10.0.0.5', '10.0.0.1', '255.0.0.0')).toBe(true);
  });
});

describe('pairing string', () => {
  const info = { name: 'worker', host: '192.168.1.50', port: 41241, token: 'tok_abc-123', fingerprint: 'AB:'.repeat(31) + 'AB' };

  it('round-trips', () => {
    const decoded = decodePairing(encodePairing(info));
    expect(decoded).toEqual({ ...info, fingerprint: 'ab'.repeat(32) });
  });

  it('rejects malformed strings', () => {
    expect(() => decodePairing('https://192.168.1.50:41241/?token=x&fp=sha256:' + 'ab'.repeat(32))).toThrow(/a2a:\/\//);
    expect(() => decodePairing('a2a://192.168.1.50:41241/?fp=sha256:' + 'ab'.repeat(32))).toThrow(/token/);
    expect(() => decodePairing('a2a://192.168.1.50:41241/?token=x&fp=sha256:abc')).toThrow(/SHA-256/);
  });
});

function fixture(name: string): Progress[] {
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8').split('\n').filter(Boolean);
  return lines.flatMap((l) => mapClaudeEvent(JSON.parse(l), '/repo'));
}

describe('stream-json mapping (recorded from claude 2.1.311)', () => {
  it('maps a tool-using turn', () => {
    const progress = fixture('claude-basic.jsonl');
    expect(progress.map((p) => p.kind)).toEqual(['init', 'tool', 'text', 'result']);
    const init = progress[0] as Extract<Progress, { kind: 'init' }>;
    expect(init.mcpServers).toEqual([]);
    expect(init.permissionMode).toBe('auto');
    expect((progress[1] as Extract<Progress, { kind: 'tool' }>).summary).toBe('Bash: ls');
    const result = (progress[3] as Extract<Progress, { kind: 'result' }>).result;
    expect(result).toMatchObject({ ok: true, subtype: 'success', queuedTurns: 0, numTurns: 2 });
    expect(result.sessionId).toBe(init.sessionId);
    expect(result.text).toContain('2 files');
  });

  it('folds a mid-turn message into one result', () => {
    const progress = fixture('claude-inject.jsonl');
    const results = progress.filter((p) => p.kind === 'result');
    expect(results).toHaveLength(1);
    const text = progress.filter((p) => p.kind === 'text').map((p) => (p as { text: string }).text).join('\n');
    expect(text).toContain('BANANA');
  });

  it('summarizes tools with repo-relative paths', () => {
    expect(summarizeTool('Read', { file_path: '/repo/system-index.yml' }, '/repo')).toBe('Read system-index.yml');
    expect(summarizeTool('Grep', { pattern: 'authorize', path: '/repo/workspace' }, '/repo')).toBe('Grep "authorize" in workspace');
    expect(summarizeTool('mcp__example__query', {})).toBe('MCP example.query');
    expect(summarizeTool('Bash', { command: 'x'.repeat(500) }).length).toBeLessThanOrEqual(160);
  });

  it('maps failed tool results and error results', () => {
    const [err] = mapClaudeEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'denied' }] } });
    expect(err).toMatchObject({ kind: 'tool_error', preview: 'denied' });
    const [res] = mapClaudeEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's' });
    expect(res).toMatchObject({ kind: 'result', result: { ok: false, subtype: 'error_during_execution' } });
  });
});

describe('NEEDS_INPUT detection', () => {
  it('only triggers at the start of a line', () => {
    expect(extractNeedsInput('NEEDS_INPUT: Which env?')).toBe('Which env?');
    expect(extractNeedsInput('I looked around.\nNEEDS_INPUT: prod or staging?')).toBe('prod or staging?');
    expect(extractNeedsInput('If blocked, I would reply NEEDS_INPUT: but I am not.')).toBeUndefined();
    expect(extractNeedsInput('All done.')).toBeUndefined();
  });
});

describe('Slots', () => {
  it('runs FIFO within the limit and lets queued entries withdraw', async () => {
    const slots = new Slots(1);
    const order: string[] = [];
    const releaseA = await slots.acquire('a');
    const b = slots.acquire('b').then((rel) => (order.push('b'), rel));
    const c = slots.acquire('c').catch(() => order.push('c withdrawn'));
    const d = slots.acquire('d').then((rel) => (order.push('d'), rel));
    expect(slots.queued).toEqual(['b', 'c', 'd']);
    expect(slots.withdraw('c')).toBe(true);
    releaseA();
    (await b)();
    await c;
    (await d)();
    expect(order).toEqual(['c withdrawn', 'b', 'd']);
    expect(slots.running).toEqual([]);
  });
});

describe('claude invocation', () => {
  it('locks down MCP and permissions by default', () => {
    const args = buildClaudeArgs({ claudeBin: 'claude', cwd: '/repo', permissionMode: 'auto', allowMcp: false, model: 'opus', effort: 'high' });
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--permission-prompts', 'none', '--model', 'opus', '--effort', 'high']));
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('auto');
    expect(buildClaudeArgs({ claudeBin: 'claude', cwd: '/repo', permissionMode: 'auto', allowMcp: true })).not.toContain('--strict-mcp-config');
  });

  it('does not leak a parent Claude session into the worker', () => {
    const env = workerEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_EFFORT: 'max', CLAUDE_CODE_SESSION_ID: 'x', ANTHROPIC_API_KEY: 'k' });
    expect(env).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'k' });
  });
});
