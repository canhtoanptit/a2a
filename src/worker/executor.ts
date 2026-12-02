import { TaskState, type Message, type Task } from '@a2a-js/sdk';
import { AgentEvent, type AgentExecutor, type ExecutionEventBus, type RequestContext } from '@a2a-js/sdk/server';
import { randomUUID } from 'node:crypto';
import type { AuditFn, Logger } from '../shared/log.js';
import {
  EFFORTS,
  META,
  MODEL_PATTERN,
  agentMessage,
  dataPart,
  partsToText,
  stateName,
  textPart,
  type Effort,
} from '../shared/protocol.js';
import { ClaudeSession, type SessionOptions, type SessionOutcome } from './claude-session.js';
import type { ContextStore } from './config.js';
import { extractNeedsInput, type Progress } from './event-map.js';
import { Slots } from './queue.js';

export const WORKER_SYSTEM_PROMPT = `You are running as a delegated worker agent over the A2A protocol. Tasks come from an orchestrator agent on another machine, not from a person at this terminal.
- Work autonomously in this repository until the task is done. Nobody can answer questions or approve permission prompts mid-task; anything that needs approval is denied, so pick another approach or report the limitation.
- The orchestrator may send extra messages while you work. Treat them as updated instructions.
- End with a concise, self-contained report: what you did, key findings, files changed (paths), and anything left undone. The orchestrator sees only your final message plus a short progress log.
- If you truly cannot continue without information only the orchestrator has, stop and start your final message with "NEEDS_INPUT:" followed by the specific question(s).
- Do not commit, push, or open pull requests unless the task explicitly asks for it.`;

export interface ExecutorOptions {
  repo: string;
  claudeBin: string;
  model?: string;
  effort?: Effort;
  permissionMode: string;
  allowMcp: boolean;
  allowOverrides: boolean;
  maxBudgetUsd?: number;
  taskTimeoutMs: number;
  maxConcurrent: number;
  contexts: Pick<ContextStore, 'get' | 'set'>;
  log: Logger;
  audit: AuditFn;
  /** Injection point for tests. */
  createSession?: (opts: SessionOptions) => ClaudeSession;
}

/** Set by the daemon's user builder so the executor can attribute tasks to a peer. */
export interface PeerUser {
  readonly isAuthenticated: boolean;
  readonly userName: string;
  readonly peer: string;
}

interface LiveTask {
  taskId: string;
  contextId: string;
  bus: ExecutionEventBus;
  prompt: string;
  peer: string;
  model?: string;
  effort?: string;
  session?: ClaudeSession;
  /** Messages that arrived after the session stopped accepting input; delivered by resuming. */
  pending: string[];
  canceled: boolean;
  timedOut: boolean;
  costUsd: number;
  queuedAt: number;
  startedAt?: number;
  lastActivity: number;
  lastSummary?: string;
  done: Promise<void>;
}

export interface TaskStatusInfo {
  taskId: string;
  contextId: string;
  state: 'queued' | 'running';
  peer: string;
  prompt: string;
  model?: string;
  effort?: string;
  queuedAt: string;
  startedAt?: string;
  lastActivity: string;
  lastSummary?: string;
}

const now = () => new Date().toISOString();

export class ClaudeCodeExecutor implements AgentExecutor {
  private readonly live = new Map<string, LiveTask>();
  /** taskId → Claude session id, so a reply to an input-required task resumes the same session. */
  private readonly taskSessions = new Map<string, string>();
  private readonly slots: Slots;
  private shuttingDown = false;

  constructor(private readonly opts: ExecutorOptions) {
    this.slots = new Slots(opts.maxConcurrent);
  }

  execute = async (ctx: RequestContext, bus: ExecutionEventBus): Promise<void> => {
    const text = partsToText(ctx.userMessage.parts).trim();
    const running = this.live.get(ctx.taskId);
    if (running) return this.steer(running, ctx, bus, text);

    const peer = (ctx.context.user as PeerUser | undefined)?.peer ?? 'unknown';
    const ids = { taskId: ctx.taskId, contextId: ctx.contextId };

    if (!text || this.shuttingDown) {
      const reason = !text ? 'Empty message: send the task as a text part.' : 'Worker is shutting down.';
      bus.publish(AgentEvent.task(this.taskSnapshot(ctx, TaskState.TASK_STATE_REJECTED, agentMessage(reason, ids))));
      this.opts.audit('task.rejected', { peer, ...ids, reason });
      return;
    }

    const { model, effort, notes } = this.resolveOverrides(ctx);
    let resolveDone!: () => void;
    const live: LiveTask = {
      ...ids,
      bus,
      prompt: text,
      peer,
      model,
      effort,
      pending: [],
      canceled: false,
      timedOut: false,
      costUsd: 0,
      queuedAt: Date.now(),
      lastActivity: Date.now(),
      done: new Promise((r) => (resolveDone = r)),
    };
    this.live.set(ctx.taskId, live);

    // A follow-up to an input-required task resumes that task's session; a new task in a known context resumes the context's.
    const resumeId = (ctx.task && this.taskSessions.get(ctx.taskId)) || this.opts.contexts.get(ctx.contextId);

    bus.publish(AgentEvent.task(this.taskSnapshot(ctx, TaskState.TASK_STATE_SUBMITTED)));
    for (const note of notes) this.status(live, TaskState.TASK_STATE_SUBMITTED, note, 'note');
    this.opts.audit('task.received', { peer, ...ids, model, effort, resume: Boolean(resumeId), prompt: text.slice(0, 4000) });
    this.opts.log.info(`task ${ctx.taskId} received from ${peer}`, { contextId: ctx.contextId, resume: Boolean(resumeId) });

    try {
      await this.run(live, text, resumeId);
    } catch (err) {
      this.opts.log.error(`task ${ctx.taskId} crashed`, { error: (err as Error).stack });
      if (!live.canceled) this.status(live, TaskState.TASK_STATE_FAILED, `Worker error: ${(err as Error).message}`, 'note');
    } finally {
      this.live.delete(ctx.taskId);
      resolveDone();
    }
  };

  cancelTask = async (taskId: string, bus: ExecutionEventBus): Promise<void> => {
    const live = this.live.get(taskId);
    if (live) {
      live.canceled = true;
      if (!this.slots.withdraw(taskId)) live.session?.interrupt();
    }
    // The task may also be idle in input-required, with no live process: publishing is enough.
    bus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId: live?.contextId ?? '',
        status: { state: TaskState.TASK_STATE_CANCELED, message: undefined, timestamp: now() },
        metadata: { [META.kind]: 'note' },
      }),
    );
    this.opts.audit('task.canceled', { taskId, peer: live?.peer });
    this.opts.log.info(`task ${taskId} canceled`);
  };

  statusInfo(): { running: TaskStatusInfo[]; queued: TaskStatusInfo[] } {
    const info = (l: LiveTask, state: TaskStatusInfo['state']): TaskStatusInfo => ({
      taskId: l.taskId,
      contextId: l.contextId,
      state,
      peer: l.peer,
      prompt: l.prompt.length > 200 ? `${l.prompt.slice(0, 199)}…` : l.prompt,
      model: l.model,
      effort: l.effort,
      queuedAt: new Date(l.queuedAt).toISOString(),
      startedAt: l.startedAt ? new Date(l.startedAt).toISOString() : undefined,
      lastActivity: new Date(l.lastActivity).toISOString(),
      lastSummary: l.lastSummary,
    });
    const queuedIds = new Set(this.slots.queued);
    const all = [...this.live.values()];
    return {
      running: all.filter((l) => !queuedIds.has(l.taskId)).map((l) => info(l, 'running')),
      queued: all.filter((l) => queuedIds.has(l.taskId)).map((l) => info(l, 'queued')),
    };
  }

  /** Cancels everything in flight and waits (bounded) for the Claude processes to exit. */
  async shutdown(timeoutMs = 15_000): Promise<void> {
    this.shuttingDown = true;
    const all = [...this.live.values()];
    for (const live of all) await this.cancelTask(live.taskId, live.bus);
    await Promise.race([Promise.all(all.map((l) => l.done)), new Promise((r) => setTimeout(r, timeoutMs))]);
  }

  // ---------------------------------------------------------------------------

  private async run(live: LiveTask, prompt: string, resumeId: string | undefined): Promise<void> {
    const ahead = this.slots.running.length + this.slots.queued.length;
    if (ahead >= this.opts.maxConcurrent) {
      this.status(live, TaskState.TASK_STATE_SUBMITTED, `Queued: ${ahead - this.opts.maxConcurrent + 1} task(s) ahead`, 'note');
    }
    let release: () => void;
    try {
      release = await this.slots.acquire(live.taskId);
    } catch {
      return; // withdrawn by cancel while queued; cancelTask already published CANCELED
    }

    let outcome: SessionOutcome | undefined;
    let sessionId = resumeId;
    const timer = setTimeout(() => {
      live.timedOut = true;
      live.session?.interrupt();
    }, this.opts.taskTimeoutMs);
    try {
      if (live.canceled) return;
      live.startedAt = Date.now();
      // Messages sent while the task waited in the queue join the original prompt.
      let input = [prompt, ...live.pending.splice(0)].join('\n\n');
      for (;;) {
        const label = [live.model ?? 'default model', live.effort ? `effort ${live.effort}` : undefined, sessionId ? 'resuming session' : undefined]
          .filter(Boolean)
          .join(', ');
        this.status(live, TaskState.TASK_STATE_WORKING, `Starting Claude (${label})`, 'note');

        const session = this.newSession(live, sessionId);
        live.session = session;
        session.on('progress', (p) => this.onProgress(live, p));
        session.start(input);
        outcome = await session.done;
        live.session = undefined;
        live.costUsd += outcome.lastResult?.costUsd ?? 0;

        if (outcome.sessionId) {
          sessionId = outcome.sessionId;
          this.taskSessions.set(live.taskId, sessionId);
          this.opts.contexts.set(live.contextId, sessionId);
        }
        // Messages that arrived after input closed: deliver them by resuming the same session.
        if (live.canceled || live.timedOut || live.pending.length === 0 || !sessionId) break;
        input = live.pending.splice(0).join('\n\n');
      }
    } finally {
      clearTimeout(timer);
      release();
    }
    this.finish(live, outcome);
  }

  private newSession(live: LiveTask, resumeSessionId: string | undefined): ClaudeSession {
    const opts: SessionOptions = {
      claudeBin: this.opts.claudeBin,
      cwd: this.opts.repo,
      model: live.model,
      effort: live.effort,
      permissionMode: this.opts.permissionMode,
      resumeSessionId,
      allowMcp: this.opts.allowMcp,
      maxBudgetUsd: this.opts.maxBudgetUsd,
      appendSystemPrompt: WORKER_SYSTEM_PROMPT,
    };
    return this.opts.createSession ? this.opts.createSession(opts) : new ClaudeSession(opts);
  }

  private finish(live: LiveTask, outcome: SessionOutcome | undefined): void {
    if (live.canceled) return; // CANCELED already published
    const r = outcome?.lastResult;
    const elapsed = live.startedAt ? (Date.now() - live.startedAt) / 1000 : 0;
    const stats = {
      sessionId: outcome?.sessionId,
      costUsd: Number(live.costUsd.toFixed(4)),
      durationMs: live.startedAt ? Date.now() - live.startedAt : 0,
      numTurns: r?.numTurns,
      model: live.model,
      effort: live.effort,
    };
    const summary = `${elapsed.toFixed(1)}s · $${stats.costUsd.toFixed(4)}${r?.numTurns ? ` · ${r.numTurns} turns` : ''}`;
    let state: TaskState;
    let note: string;

    if (live.timedOut) {
      state = TaskState.TASK_STATE_FAILED;
      note = `Timed out after ${Math.round(this.opts.taskTimeoutMs / 60000)} min.${r?.text ? ` Last output:\n${r.text}` : ''}`;
    } else if (!r) {
      state = TaskState.TASK_STATE_FAILED;
      const code = outcome ? `exit code ${outcome.exitCode ?? outcome.signal}` : 'never started';
      note = `Claude exited without a result (${code}).${outcome?.stderrTail ? `\n${outcome.stderrTail}` : ''}`;
    } else if (!r.ok) {
      state = TaskState.TASK_STATE_FAILED;
      note = `Claude ended with ${r.subtype}${r.terminalReason ? ` (${r.terminalReason})` : ''}.${r.text ? `\n${r.text}` : ''}`;
    } else {
      const question = extractNeedsInput(r.text);
      if (question) {
        state = TaskState.TASK_STATE_INPUT_REQUIRED;
        note = question;
      } else {
        state = TaskState.TASK_STATE_COMPLETED;
        note = `Done (${summary})`;
        live.bus.publish(
          AgentEvent.artifactUpdate({
            taskId: live.taskId,
            contextId: live.contextId,
            artifact: {
              artifactId: randomUUID(),
              name: 'result',
              description: 'Final report from the worker',
              parts: [textPart(r.text), dataPart(stats)],
              metadata: {},
              extensions: [],
            },
            append: false,
            lastChunk: true,
            metadata: {},
          }),
        );
      }
    }
    this.status(live, state, note, 'note', stats);
    this.opts.audit('task.finished', { taskId: live.taskId, peer: live.peer, state: stateName(state), ...stats });
    this.opts.log.info(`task ${live.taskId} ${stateName(state)} (${summary})`);
  }

  /** True while a task has an execution in this process (queued or running). */
  isLive(taskId: string): boolean {
    return this.live.has(taskId);
  }

  /**
   * A message for a task that is still queued or running: inject it into the
   * live session, or hold it for the next resume. `bus` here is a short-lived
   * bus from SteeringBusManager, separate from the running task's bus, so the
   * task event the SDK requires doesn't break the original stream's ordering.
   */
  private async steer(live: LiveTask, ctx: RequestContext, bus: ExecutionEventBus, text: string): Promise<void> {
    let note: string;
    if (!text) {
      note = 'Empty message ignored';
    } else if (live.session?.send(text)) {
      note = 'Orchestrator message delivered to the running session';
    } else {
      live.pending.push(text);
      note = live.startedAt
        ? 'Orchestrator message queued; it will be delivered when the current turn ends'
        : 'Orchestrator message added to the task; it will be included when the task starts';
    }
    const state = ctx.task?.status?.state ?? TaskState.TASK_STATE_WORKING;
    const ids = { taskId: live.taskId, contextId: live.contextId };
    bus.publish(AgentEvent.task(this.taskSnapshot(ctx, state)));
    bus.publish(
      AgentEvent.statusUpdate({ ...ids, status: { state, message: agentMessage(note, ids), timestamp: now() }, metadata: { [META.kind]: 'note' } }),
    );
    this.status(live, state, note, 'note');
    if (text) this.opts.audit('task.steer', { ...ids, peer: live.peer, prompt: text.slice(0, 4000) });
  }

  private onProgress(live: LiveTask, p: Progress): void {
    live.lastActivity = Date.now();
    const working = TaskState.TASK_STATE_WORKING;
    switch (p.kind) {
      case 'init': {
        const mcp = p.mcpServers.length ? ` · MCP: ${p.mcpServers.join(', ')}` : ' · no MCP servers';
        this.status(live, working, `Session ${p.sessionId.slice(0, 8)} · ${p.model} · permissions: ${p.permissionMode}${mcp}`, 'init', {
          sessionId: p.sessionId,
          model: p.model,
          permissionMode: p.permissionMode,
          mcpServers: p.mcpServers,
        });
        if (p.sessionId) this.taskSessions.set(live.taskId, p.sessionId);
        break;
      }
      case 'text':
        this.status(live, working, `${p.subagent ? '[subagent] ' : ''}${p.text}`, 'text');
        break;
      case 'tool':
        live.lastSummary = p.summary;
        this.status(live, working, `${p.subagent ? '↳ ' : ''}${p.summary}`, 'tool', { tool: p.tool, toolUseId: p.id });
        break;
      case 'tool_error':
        this.status(live, working, `Tool error: ${p.preview}`, 'tool_error', { toolUseId: p.id });
        break;
      case 'result':
        break; // the outcome is reported once the process exits
    }
  }

  private status(live: LiveTask, state: TaskState, text: string, kind: string, data?: Record<string, unknown>): void {
    const ids = { taskId: live.taskId, contextId: live.contextId };
    live.bus.publish(
      AgentEvent.statusUpdate({
        ...ids,
        status: { state, message: agentMessage(text, ids, data ? [dataPart(data)] : []), timestamp: now() },
        metadata: { [META.kind]: kind },
      }),
    );
  }

  private taskSnapshot(ctx: RequestContext, state: TaskState, message?: Message): Task {
    if (ctx.task) {
      return { ...ctx.task, status: { state, message: message ?? ctx.task.status?.message, timestamp: now() } };
    }
    return {
      id: ctx.taskId,
      contextId: ctx.contextId,
      status: { state, message, timestamp: now() },
      artifacts: [],
      history: [ctx.userMessage],
      metadata: {},
    };
  }

  private resolveOverrides(ctx: RequestContext): { model?: string; effort?: Effort; notes: string[] } {
    const meta = { ...(ctx.request.metadata ?? {}), ...(ctx.userMessage.metadata ?? {}) };
    const wantModel = meta[META.model];
    const wantEffort = meta[META.effort];
    const notes: string[] = [];
    let model = this.opts.model;
    let effort = this.opts.effort;
    if (wantModel === undefined && wantEffort === undefined) return { model, effort, notes };
    if (!this.opts.allowOverrides) {
      notes.push('Ignoring model/effort override: this worker was started without --allow-overrides');
      return { model, effort, notes };
    }
    if (typeof wantModel === 'string' && MODEL_PATTERN.test(wantModel)) model = wantModel;
    else if (wantModel !== undefined) notes.push(`Ignoring invalid model override: ${String(wantModel)}`);
    if (typeof wantEffort === 'string' && (EFFORTS as readonly string[]).includes(wantEffort)) effort = wantEffort as Effort;
    else if (wantEffort !== undefined) notes.push(`Ignoring invalid effort override: ${String(wantEffort)}`);
    return { model, effort, notes };
  }
}
