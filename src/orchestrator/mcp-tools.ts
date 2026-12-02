import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { EFFORTS, stateName } from '../shared/protocol.js';
import { TaskTracker, WorkerClient, type TrackedEvent } from './client.js';
import { discoverWorkers } from './discovery.js';
import { clip, formatEvent, formatTaskReport, formatWorkerStatus } from './format.js';
import { getPeer, loadPeers } from './peers.js';

const INSTRUCTIONS = `Delegate work to Claude Code worker agents running on other machines on this local network (A2A protocol).
Each worker runs in its own repository with its own tools. It shares none of your context, so write self-contained prompts: the goal, relevant background, constraints, and what to report back.
Typical flow: list_workers → delegate_task → get_task_updates until the state is completed, failed, canceled, or input-required → if input-required, answer with send_message.
Tasks run asynchronously. Use wait_seconds to block for progress instead of polling rapidly. Use context_id to give a worker a follow-up that remembers the earlier conversation.`;

type ToolExtra = {
  _meta?: { progressToken?: string | number };
  sendNotification: (n: { method: 'notifications/progress'; params: { progressToken: string | number; progress: number; message?: string } }) => Promise<void>;
};

/** Forwards live events as MCP progress notifications when the client asked for them. */
function progressForwarder(extra: ToolExtra): ((e: TrackedEvent) => void) | undefined {
  const token = extra._meta?.progressToken;
  if (token === undefined) return undefined;
  return (e) => {
    void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: e.seq, message: clip(formatEvent(e), 200) } }).catch(() => {});
  };
}

function text(t: string) {
  return { content: [{ type: 'text' as const, text: t }] };
}

function fail(err: unknown) {
  return { content: [{ type: 'text' as const, text: `Error: ${(err as Error).message ?? String(err)}` }], isError: true };
}

/** Builds the orchestrator MCP server; each server keeps its own worker clients and task tracker. */
export function createMcpServer(): McpServer {
  const clients = new Map<string, WorkerClient>();
  function clientFor(alias: string): WorkerClient {
    const peer = getPeer(alias);
    const cached = clients.get(alias);
    if (cached && cached.info.host === peer.host && cached.info.port === peer.port && cached.info.token === peer.token) return cached;
    const fresh = new WorkerClient(alias, peer);
    clients.set(alias, fresh);
    return fresh;
  }

  const tracker = new TaskTracker(clientFor);

  /** Resolves which worker owns a task: explicit, or remembered from delegate_task. */
  function workerForTask(taskId: string, worker?: string): string {
    const w = worker ?? tracker.get(taskId)?.worker;
    if (!w) throw new Error(`Unknown task ${taskId} in this session: pass the worker name too.`);
    return w;
  }

  const server = new McpServer({ name: 'a2a-orchestrator', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  server.registerTool(
    'list_workers',
    {
      title: 'List A2A workers',
      description:
        'List paired worker agents with their online status, repository, model/effort, and current load. ' +
        'Also browses the LAN (mDNS) for workers that are advertising but not yet paired.',
      inputSchema: { discover_seconds: z.number().min(0).max(10).default(2).describe('How long to browse mDNS; 0 to skip.') },
    },
    async ({ discover_seconds }) => {
      try {
        const discovered = discover_seconds > 0 ? await discoverWorkers(discover_seconds).catch(() => []) : [];
        const peers = loadPeers(); // after discovery, which may have refreshed addresses
        const lines: string[] = [];
        for (const [alias, peer] of Object.entries(peers)) {
          try {
            lines.push(formatWorkerStatus(alias, await clientFor(alias).status(), `${peer.host}:${peer.port}`));
          } catch (err) {
            lines.push(`• ${alias} — offline or unreachable at ${peer.host}:${peer.port} (${(err as Error).message})`);
          }
        }
        const unpaired = discovered.filter((d) => !d.pairedAs);
        if (unpaired.length) {
          lines.push('', 'Advertising on the LAN but not paired (run `a2a-worker pair` on that machine, then `a2a-orchestrator add`):');
          for (const d of unpaired) lines.push(`• ${d.name} at ${d.host}:${d.port}`);
        }
        if (!lines.length) lines.push('No workers paired. On the worker machine run `a2a-worker pair`, then here: a2a-orchestrator add <name> "<pairing string>".');
        return text(lines.join('\n'));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'delegate_task',
    {
      title: 'Delegate a task to a worker',
      description:
        'Start a task on a worker agent. Returns the task id at once and keeps streaming progress in the background. ' +
        'With wait_seconds > 0 it also waits (up to that long) for the task to finish or ask for input, and returns the progress so far.',
      inputSchema: {
        worker: z.string().describe('Worker name from list_workers.'),
        prompt: z.string().min(1).describe('Complete, self-contained instructions for the worker.'),
        context_id: z.string().optional().describe('Continue an earlier conversation with this worker (from a previous task).'),
        model: z.string().optional().describe("Per-task model override, e.g. 'sonnet' (only if the worker allows overrides)."),
        effort: z.enum(EFFORTS).optional().describe('Per-task effort override (only if the worker allows overrides).'),
        wait_seconds: z.number().int().min(0).max(600).default(60).describe('How long to wait for completion before returning.'),
      },
    },
    async ({ worker, prompt, context_id, model, effort, wait_seconds }, extra) => {
      try {
        const task = await tracker.delegate(worker, prompt, { contextId: context_id, model, effort });
        await tracker.wait(task.taskId, wait_seconds * 1000, progressForwarder(extra as ToolExtra));
        return text(formatTaskReport(task, tracker.takeUpdates(task.taskId)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'get_task_updates',
    {
      title: 'Follow a delegated task',
      description:
        'Return progress since the last call, the current state, and the result once done. ' +
        'Waits up to wait_seconds for the task to finish or ask for input before returning.',
      inputSchema: {
        task_id: z.string(),
        worker: z.string().optional().describe('Needed only for tasks not started in this session.'),
        wait_seconds: z.number().int().min(0).max(600).default(60),
        from_start: z.boolean().default(false).describe('Replay all buffered progress, not just new events.'),
      },
    },
    async ({ task_id, worker, wait_seconds, from_start }, extra) => {
      try {
        const task = tracker.get(task_id) ?? (await tracker.attach(workerForTask(task_id, worker), task_id));
        await tracker.wait(task_id, wait_seconds * 1000, progressForwarder(extra as ToolExtra));
        return text(formatTaskReport(task, tracker.takeUpdates(task_id, from_start)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'send_message',
    {
      title: 'Message a task',
      description:
        'Send a message to a task. Answers an input-required question, steers a task that is still running ' +
        '(delivered into the live session), or starts a follow-up task in the same conversation if the task already finished.',
      inputSchema: {
        task_id: z.string(),
        text: z.string().min(1),
        worker: z.string().optional().describe('Needed only for tasks not started in this session.'),
        wait_seconds: z.number().int().min(0).max(600).default(30),
      },
    },
    async ({ task_id, text: body, worker, wait_seconds }, extra) => {
      try {
        const { task, mode } = await tracker.send(workerForTask(task_id, worker), task_id, body);
        await tracker.wait(task.taskId, wait_seconds * 1000, progressForwarder(extra as ToolExtra));
        const how = { reply: 'Reply delivered; the task resumed.', steer: 'Message delivered to the running task.', 'follow-up': `The task had finished, so a follow-up task ${task.taskId} was started in the same context.` }[mode];
        return text(`${how}\n\n${formatTaskReport(task, tracker.takeUpdates(task.taskId))}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'cancel_task',
    {
      title: 'Cancel a task',
      description: 'Stop a queued or running task on its worker.',
      inputSchema: { task_id: z.string(), worker: z.string().optional() },
    },
    async ({ task_id, worker }) => {
      try {
        const w = workerForTask(task_id, worker);
        const task = await tracker.cancel(w, task_id);
        return text(`Task ${task_id} on "${w}": ${task ? stateName(task.state) : 'cancel requested'}.`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description: 'Tasks delegated from this session, plus (with worker set) the recent tasks that worker knows about.',
      inputSchema: { worker: z.string().optional() },
    },
    async ({ worker }) => {
      try {
        const lines: string[] = [];
        const local = [...tracker.tasks.values()].filter((t) => !worker || t.worker === worker);
        if (local.length) {
          lines.push('Delegated from this session:');
          for (const t of local) lines.push(`• ${t.taskId} [${t.worker}] ${stateName(t.state)} — ${clip(t.prompt || '(attached)', 90)}`);
        }
        if (worker) {
          const remote = await clientFor(worker).listTasks(20);
          lines.push('', `Recent tasks on "${worker}":`);
          for (const t of remote) lines.push(`• ${t.id} ${stateName(t.status?.state)} (context ${t.contextId})`);
        }
        return text(lines.join('\n') || 'No tasks yet.');
      } catch (err) {
        return fail(err);
      }
    },
  );

  return server;
}
