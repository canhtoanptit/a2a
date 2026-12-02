import { TaskState } from '@a2a-js/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TaskTracker, WorkerClient, isSettled, type TrackedEvent } from '../src/orchestrator/client.js';
import { discoverWorkers } from '../src/orchestrator/discovery.js';
import { createMcpServer } from '../src/orchestrator/mcp-tools.js';
import { savePeer } from '../src/orchestrator/peers.js';
import { listLanInterfaces } from '../src/shared/net.js';
import { partsToText } from '../src/shared/protocol.js';
import type { PairingInfo } from '../src/shared/pairing.js';
import { paths } from '../src/shared/paths.js';
import { pinnedFetch } from '../src/shared/tls.js';
import { newToken, type WorkerConfig } from '../src/worker/config.js';
import { startDaemon, type Daemon } from '../src/worker/daemon.js';

const FAKE_CLAUDE = path.join(__dirname, 'fixtures', 'fake-claude.mjs');

// Real HTTPS server on the real LAN interface, real A2A client; only `claude` is faked.
describe.skipIf(listLanInterfaces().length === 0)('worker daemon over the LAN', () => {
  let daemon: Daemon;
  let info: PairingInfo;
  let client: WorkerClient;
  let tracker: TaskTracker;

  beforeAll(async () => {
    fs.chmodSync(FAKE_CLAUDE, 0o755);
    const cfg: WorkerConfig = {
      name: 'test-worker',
      repo: process.cwd(),
      port: 42000 + Math.floor(Math.random() * 1000),
      effort: 'low',
      maxConcurrent: 1,
      taskTimeoutMin: 1,
      permissionMode: 'auto',
      claudeBin: FAKE_CLAUDE,
      token: newToken(),
      allowMcp: false,
      allowOverrides: true,
    };
    daemon = await startDaemon(cfg);
    info = { name: cfg.name, host: daemon.state.host, port: cfg.port, token: cfg.token, fingerprint: daemon.state.fingerprint };
    client = new WorkerClient('t', info);
    tracker = new TaskTracker(() => client);
  });

  afterAll(async () => {
    await daemon?.close('tests finished');
  });

  async function settle(taskId: string) {
    const t = tracker.get(taskId)!;
    while (!isSettled(t.state)) await tracker.wait(taskId, 5000);
    return t;
  }

  async function waitForEvent(taskId: string, pred: (e: TrackedEvent) => boolean, timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (tracker.get(taskId)!.events.some(pred)) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('timed out waiting for event');
  }

  it('serves the agent card without auth', async () => {
    const res = await pinnedFetch(info.fingerprint)(`https://${info.host}:${info.port}/.well-known/agent-card.json`);
    const card = (await res.json()) as { name: string; supportedInterfaces: Array<{ url: string }>; capabilities: { streaming: boolean } };
    expect(card.name).toBe('test-worker');
    expect(card.capabilities.streaming).toBe(true);
    expect(card.supportedInterfaces[0].url).toBe(`https://${info.host}:${info.port}/a2a/jsonrpc`);
  });

  it('is discoverable over mDNS without advertising the token', async () => {
    const found = (await discoverWorkers(2)).find((w) => w.name === 'test-worker');
    expect(found).toMatchObject({ host: info.host, port: info.port, fingerprint: info.fingerprint });
    expect(JSON.stringify(found)).not.toContain(info.token);
  });

  it('completes a task and streams its progress', async () => {
    const t = await settle((await tracker.delegate('t', 'hello world')).taskId);
    expect(t.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(t.result).toBe('Done: hello world');
    expect(t.resultStats).toMatchObject({ costUsd: 0.0012, effort: 'low' });
    const texts = tracker.takeUpdates(t.taskId).map((e) => e.text);
    expect(texts).toContain('Bash: git status');
    expect(texts.some((x) => x.includes('permissions: auto · no MCP servers'))).toBe(true);
    expect(fs.readFileSync(paths.auditLog, 'utf8')).toContain('"event":"task.finished"');
  });

  it('resumes the same Claude session for a follow-up in the same context', async () => {
    const first = await settle((await tracker.delegate('t', 'first')).taskId);
    const second = await settle((await tracker.delegate('t', 'second', { contextId: first.contextId })).taskId);
    expect(second.contextId).toBe(first.contextId);
    expect(second.result).toMatch(/^Done: second \| resumed [0-9a-f-]{36}$/);
  });

  it('asks for input, then resumes on reply', async () => {
    const t = await settle((await tracker.delegate('t', 'please ASK me')).taskId);
    expect(t.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(t.statusText).toBe('Which environment should I use?');

    const { mode } = await tracker.send('t', t.taskId, 'staging');
    expect(mode).toBe('reply');
    await settle(t.taskId);
    expect(t.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(t.result).toMatch(/^Done: staging \| resumed /);
  });

  it('steers a running task without breaking its stream', async () => {
    const t = await tracker.delegate('t', 'SLOW job');
    await waitForEvent(t.taskId, (e) => e.text === 'Bash: git status');
    const { mode } = await tracker.send('t', t.taskId, 'also check README');
    expect(mode).toBe('steer');
    await settle(t.taskId);
    expect(t.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(t.result).toBe('Done: SLOW job | steered: also check README');
    expect(t.error).toBeUndefined();
    expect(t.events.some((e) => e.text.includes('delivered to the running session'))).toBe(true);
  });

  it('cancels a running task and stops the process', async () => {
    const t = await tracker.delegate('t', 'SLOW cancel me');
    await waitForEvent(t.taskId, (e) => e.text === 'Bash: git status');
    await tracker.cancel('t', t.taskId);
    await settle(t.taskId);
    expect(t.state).toBe(TaskState.TASK_STATE_CANCELED);
    for (let i = 0; i < 50 && (await client.status()).running.length; i++) await new Promise((r) => setTimeout(r, 50));
    expect((await client.status()).running).toEqual([]);
    expect((await client.getTask(t.taskId)).status?.state).toBe(TaskState.TASK_STATE_CANCELED);
  });

  it('queues tasks beyond max concurrency', async () => {
    const a = await tracker.delegate('t', 'SLOW first in line');
    const b = await tracker.delegate('t', 'second in line');
    const status = await client.status();
    expect(status.running.map((r) => r.taskId)).toEqual([a.taskId]);
    expect(status.queued.map((q) => q.taskId)).toEqual([b.taskId]);
    expect(b.events.some((e) => e.text.startsWith('Queued: 1 task(s) ahead'))).toBe(true);
    await settle(a.taskId);
    await settle(b.taskId);
    expect(b.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it('reports a failed run', async () => {
    const t = await settle((await tracker.delegate('t', 'FAIL please')).taskId);
    expect(t.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(t.statusText).toContain('error_max_turns');
  });

  it('applies per-task overrides when the worker allows them', async () => {
    const t = await settle((await tracker.delegate('t', 'hi', { model: 'sonnet', effort: 'max' })).taskId);
    expect(t.events.some((e) => e.kind === 'init' && e.text.includes('sonnet'))).toBe(true);
    expect(t.resultStats).toMatchObject({ model: 'sonnet', effort: 'max' });
  });

  it('rejects a wrong token', async () => {
    await expect(new WorkerClient('bad', { ...info, token: 'wrong' }).status()).rejects.toThrow(/token/);
    await expect(new WorkerClient('bad', { ...info, token: 'wrong' }).getTask('x')).rejects.toThrow();
  });

  it('refuses a server whose certificate does not match the pin', async () => {
    await expect(pinnedFetch('00'.repeat(32))(`https://${info.host}:${info.port}/healthz`)).rejects.toThrow();
  });

  // The orchestrator's MCP tools, driven by a real MCP client over an in-memory transport.
  describe('orchestrator MCP server', () => {
    let mcp: Client;

    beforeAll(async () => {
      savePeer('t', info);
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await createMcpServer().connect(serverSide);
      mcp = new Client({ name: 'test-orchestrator', version: '0.0.0' });
      await mcp.connect(clientSide);
    });

    afterAll(async () => {
      await mcp?.close();
    });

    async function call(name: string, args: Record<string, unknown>, onprogress?: (p: { message?: string }) => void) {
      const res = await mcp.callTool({ name, arguments: args }, undefined, onprogress ? { onprogress } : undefined);
      const body = (res.content as Array<{ text: string }>).map((c) => c.text).join('\n');
      return { body, isError: !!res.isError };
    }

    const taskIdOf = (body: string) => /^Task ([0-9a-f-]{36})/m.exec(body)![1];

    // The MCP server has its own tracker, so watch the task on the worker itself.
    async function waitForRemoteStatus(taskId: string, text: string, timeoutMs = 5000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const task = await client.getTask(taskId, 50);
        if (task.history.some((m) => partsToText(m.parts) === text)) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`timed out waiting for "${text}"`);
    }

    it('lists its tools and the paired worker', async () => {
      const { tools } = await mcp.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(['cancel_task', 'delegate_task', 'get_task_updates', 'list_tasks', 'list_workers', 'send_message']);
      const { body } = await call('list_workers', { discover_seconds: 0 });
      expect(body).toContain('• t — online');
    });

    it('delegates, steers, then follows a task to its result', async () => {
      const progress: string[] = [];
      const started = await call('delegate_task', { worker: 't', prompt: 'SLOW mcp job', wait_seconds: 0 }, (p) => progress.push(p.message ?? ''));
      expect(started.body).toMatch(/State: (submitted|working)/);
      const taskId = taskIdOf(started.body);
      await waitForRemoteStatus(taskId, 'Bash: git status');

      const steered = await call('send_message', { task_id: taskId, text: 'also via mcp', wait_seconds: 0 });
      expect(steered.body).toContain('Message delivered to the running task.');

      const done = await call('get_task_updates', { task_id: taskId, wait_seconds: 10 }, (p) => progress.push(p.message ?? ''));
      expect(done.body).toContain('State: completed');
      expect(done.body).toContain('RESULT:\nDone: SLOW mcp job | steered: also via mcp');
      expect(progress.some((m) => m.includes('Done ('))).toBe(true);
    });

    it('surfaces a question and resumes on reply', async () => {
      const asked = await call('delegate_task', { worker: 't', prompt: 'ASK via mcp', wait_seconds: 10 });
      expect(asked.body).toContain('THE WORKER NEEDS INPUT:\nWhich environment should I use?');
      const replied = await call('send_message', { task_id: taskIdOf(asked.body), text: 'prod', wait_seconds: 10 });
      expect(replied.body).toContain('Reply delivered; the task resumed.');
      expect(replied.body).toMatch(/RESULT:\nDone: prod \| resumed /);
    });

    it('cancels through the tool and reports errors as tool errors', async () => {
      const started = await call('delegate_task', { worker: 't', prompt: 'SLOW cancel via mcp', wait_seconds: 0 });
      const taskId = taskIdOf(started.body);
      await waitForRemoteStatus(taskId, 'Bash: git status');
      expect((await call('cancel_task', { task_id: taskId })).body).toContain('canceled');

      const unknown = await call('delegate_task', { worker: 'nope', prompt: 'hi', wait_seconds: 0 });
      expect(unknown.isError).toBe(true);
      expect((await call('get_task_updates', { task_id: 'not-a-task', wait_seconds: 0 })).isError).toBe(true);
    });
  });
});
