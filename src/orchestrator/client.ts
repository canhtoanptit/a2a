import { Role, TaskState, type SendMessageRequest, type StreamResponse, type Task } from '@a2a-js/sdk';
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory, type Client } from '@a2a-js/sdk/client';
import { EventEmitter } from 'node:events';
import { baseUrl, type PairingInfo } from '../shared/pairing.js';
import {
  INTERRUPTED_STATES,
  META,
  STATUS_PATH,
  TERMINAL_STATES,
  newMessage,
  partsData,
  partsToText,
  stateName,
  textPart,
} from '../shared/protocol.js';
import { pinnedFetch } from '../shared/tls.js';

export interface WorkerStatus {
  name: string;
  version: string;
  pid: number;
  startedAt: string;
  url: string;
  repo: string;
  model: string | null;
  effort: string | null;
  permissionMode: string;
  allowMcp: boolean;
  allowOverrides: boolean;
  maxConcurrent: number;
  taskTimeoutMin: number;
  running: Array<{ taskId: string; contextId: string; peer: string; prompt: string; startedAt?: string; lastSummary?: string }>;
  queued: Array<{ taskId: string; contextId: string; peer: string; prompt: string; queuedAt: string }>;
}

export interface SendOptions {
  taskId?: string;
  contextId?: string;
  model?: string;
  effort?: string;
  signal?: AbortSignal;
}

export function buildRequest(text: string, opts: SendOptions, returnImmediately = false): SendMessageRequest {
  const metadata: Record<string, unknown> = {};
  if (opts.model) metadata[META.model] = opts.model;
  if (opts.effort) metadata[META.effort] = opts.effort;
  return {
    tenant: '',
    message: newMessage(Role.ROLE_USER, [textPart(text)], { taskId: opts.taskId, contextId: opts.contextId }, metadata),
    configuration: { acceptedOutputModes: [], taskPushNotificationConfig: undefined, historyLength: 0, returnImmediately },
    metadata: {},
  };
}

/** One paired worker: pinned TLS + bearer token on every request. */
export class WorkerClient {
  readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private clientPromise?: Promise<Client>;

  constructor(readonly alias: string, readonly info: PairingInfo) {
    this.base = baseUrl(info);
    this.fetchImpl = pinnedFetch(info.fingerprint, { authorization: `Bearer ${info.token}` });
  }

  client(): Promise<Client> {
    this.clientPromise ??= new ClientFactory({
      transports: [new JsonRpcTransportFactory({ fetchImpl: this.fetchImpl })],
      cardResolver: new DefaultAgentCardResolver({ fetchImpl: this.fetchImpl }),
      preferredTransports: ['JSONRPC'],
    })
      .createFromUrl(this.base)
      .catch((err) => {
        this.clientPromise = undefined;
        throw err;
      });
    return this.clientPromise;
  }

  async status(timeoutMs = 4000): Promise<WorkerStatus> {
    const res = await this.fetchImpl(`${this.base}${STATUS_PATH}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 401) throw new Error('worker rejected the token (re-pair after `a2a-worker rotate-token`)');
    if (!res.ok) throw new Error(`status request failed: HTTP ${res.status}`);
    return (await res.json()) as WorkerStatus;
  }

  async *stream(text: string, opts: SendOptions = {}): AsyncGenerator<StreamResponse> {
    const client = await this.client();
    yield* client.sendMessageStream(buildRequest(text, opts), { signal: opts.signal });
  }

  /** Fire-and-return: used to steer a task that is already streaming elsewhere. */
  async send(text: string, opts: SendOptions): Promise<void> {
    const client = await this.client();
    await client.sendMessage(buildRequest(text, opts, true));
  }

  async getTask(taskId: string, historyLength = 0): Promise<Task> {
    return (await this.client()).getTask({ tenant: '', id: taskId, historyLength });
  }

  async cancel(taskId: string): Promise<Task> {
    return (await this.client()).cancelTask({ tenant: '', id: taskId, metadata: {} });
  }

  async *resubscribe(taskId: string, signal?: AbortSignal): AsyncGenerator<StreamResponse> {
    yield* (await this.client()).resubscribeTask({ tenant: '', id: taskId }, { signal });
  }

  async listTasks(pageSize = 20): Promise<Task[]> {
    const res = await (await this.client()).listTasks({
      tenant: '',
      contextId: '',
      status: TaskState.TASK_STATE_UNSPECIFIED,
      pageSize,
      pageToken: '',
      historyLength: 0,
      statusTimestampAfter: undefined,
      includeArtifacts: false,
    });
    return res.tasks;
  }
}

// -----------------------------------------------------------------------------

export interface TrackedEvent {
  seq: number;
  at: string;
  state: string;
  kind: string;
  text: string;
}

export interface TrackedTask {
  worker: string;
  taskId: string;
  contextId: string;
  prompt: string;
  state: TaskState;
  events: TrackedEvent[];
  /** Highest seq handed to the caller via takeUpdates(). */
  delivered: number;
  seq: number;
  /** Text of the latest status message (question when input-required, error when failed). */
  statusText?: string;
  result?: string;
  resultStats?: Record<string, unknown>;
  error?: string;
  streaming: boolean;
  startedAt: string;
  updatedAt: string;
}

const MAX_EVENTS = 1000;

export function isSettled(state: TaskState): boolean {
  return TERMINAL_STATES.has(state) || INTERRUPTED_STATES.has(state);
}

/**
 * Keeps one background stream per delegated task and buffers its events, so
 * callers (an MCP tool, the CLI) can return immediately and pick up progress
 * later without holding a request open.
 */
export class TaskTracker extends EventEmitter<{ event: [TrackedTask, TrackedEvent]; settled: [TrackedTask] }> {
  readonly tasks = new Map<string, TrackedTask>();

  constructor(private readonly clientFor: (worker: string) => WorkerClient) {
    super();
  }

  get(taskId: string): TrackedTask | undefined {
    return this.tasks.get(taskId);
  }

  /** Starts a task and resolves once the worker has assigned it an id; the stream continues in the background. */
  async delegate(worker: string, prompt: string, opts: SendOptions = {}): Promise<TrackedTask> {
    const wc = this.clientFor(worker);
    const gen = wc.stream(prompt, opts);
    const first = await gen.next();
    if (first.done || first.value.payload?.$case !== 'task') {
      throw new Error(`Worker did not start a task (got ${first.done ? 'end of stream' : first.value.payload?.$case})`);
    }
    const task = first.value.payload.value;
    const tracked = this.track(worker, task, prompt);
    this.apply(tracked, first.value);
    void this.consume(tracked, gen);
    return tracked;
  }

  /**
   * Routes a message to a task: answers an input-required task (new stream),
   * steers a running one, or starts a follow-up task in the same context once
   * the task has finished.
   */
  async send(worker: string, taskId: string, text: string): Promise<{ task: TrackedTask; mode: 'reply' | 'steer' | 'follow-up' }> {
    const wc = this.clientFor(worker);
    let tracked = this.tasks.get(taskId);
    if (!tracked) {
      const task = await wc.getTask(taskId);
      tracked = this.track(worker, task, '');
      tracked.state = task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
    }
    if (TERMINAL_STATES.has(tracked.state)) {
      return { task: await this.delegate(worker, text, { contextId: tracked.contextId }), mode: 'follow-up' };
    }
    if (INTERRUPTED_STATES.has(tracked.state)) {
      const gen = wc.stream(text, { taskId, contextId: tracked.contextId });
      this.note(tracked, `Reply sent: ${text}`);
      tracked.state = TaskState.TASK_STATE_SUBMITTED;
      void this.consume(tracked, gen);
      return { task: tracked, mode: 'reply' };
    }
    await wc.send(text, { taskId, contextId: tracked.contextId });
    if (!tracked.streaming) void this.reattach(tracked);
    return { task: tracked, mode: 'steer' };
  }

  async cancel(worker: string, taskId: string): Promise<TrackedTask | undefined> {
    const task = await this.clientFor(worker).cancel(taskId);
    const tracked = this.tasks.get(taskId);
    if (tracked) this.applyTask(tracked, task);
    return tracked;
  }

  /** Follow a task this process didn't start (e.g. after an MCP server restart). */
  async attach(worker: string, taskId: string): Promise<TrackedTask> {
    const existing = this.tasks.get(taskId);
    if (existing) return existing;
    const task = await this.clientFor(worker).getTask(taskId);
    const tracked = this.track(worker, task, '');
    this.applyTask(tracked, task);
    if (!isSettled(tracked.state)) void this.reattach(tracked);
    return tracked;
  }

  /** Waits until the task settles or `waitMs` passes. Calls `onEvent` for each new event while waiting. */
  async wait(taskId: string, waitMs: number, onEvent?: (e: TrackedEvent) => void): Promise<void> {
    const tracked = this.tasks.get(taskId);
    if (!tracked || isSettled(tracked.state) || waitMs <= 0) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.off('event', onEv);
        this.off('settled', onSettled);
        resolve();
      };
      const onEv = (t: TrackedTask, e: TrackedEvent) => t.taskId === taskId && onEvent?.(e);
      const onSettled = (t: TrackedTask) => t.taskId === taskId && done();
      const timer = setTimeout(done, waitMs);
      this.on('event', onEv);
      this.on('settled', onSettled);
    });
  }

  /** Events the caller hasn't seen yet; advances the delivery cursor. */
  takeUpdates(taskId: string, fromStart = false): TrackedEvent[] {
    const t = this.tasks.get(taskId);
    if (!t) return [];
    const after = fromStart ? 0 : t.delivered;
    t.delivered = t.seq;
    return t.events.filter((e) => e.seq > after);
  }

  // ---------------------------------------------------------------------------

  private track(worker: string, task: Task, prompt: string): TrackedTask {
    const nowIso = new Date().toISOString();
    const tracked: TrackedTask = {
      worker,
      taskId: task.id,
      contextId: task.contextId,
      prompt,
      state: task.status?.state ?? TaskState.TASK_STATE_SUBMITTED,
      events: [],
      delivered: 0,
      seq: 0,
      streaming: false,
      startedAt: nowIso,
      updatedAt: nowIso,
    };
    this.tasks.set(task.id, tracked);
    return tracked;
  }

  private async consume(tracked: TrackedTask, gen: AsyncGenerator<StreamResponse>): Promise<void> {
    tracked.streaming = true;
    try {
      for await (const resp of gen) this.apply(tracked, resp);
    } catch (err) {
      tracked.error = (err as Error).message;
      this.note(tracked, `Stream error: ${tracked.error}`);
    } finally {
      tracked.streaming = false;
    }
    if (!isSettled(tracked.state)) void this.reattach(tracked);
  }

  /** Lost the stream with the task unfinished: resubscribe, falling back to polling. */
  private async reattach(tracked: TrackedTask): Promise<void> {
    if (tracked.streaming) return;
    const wc = this.clientFor(tracked.worker);
    for (let attempt = 0; attempt < 720 && !isSettled(tracked.state); attempt++) {
      try {
        tracked.streaming = true;
        for await (const resp of wc.resubscribe(tracked.taskId)) this.apply(tracked, resp);
      } catch {
        try {
          this.applyTask(tracked, await wc.getTask(tracked.taskId));
        } catch (err) {
          tracked.error = (err as Error).message;
        }
      } finally {
        tracked.streaming = false;
      }
      if (!isSettled(tracked.state)) await new Promise((r) => setTimeout(r, 5000));
    }
  }

  private apply(tracked: TrackedTask, resp: StreamResponse): void {
    const p = resp.payload;
    if (!p) return;
    switch (p.$case) {
      case 'task':
        this.applyTask(tracked, p.value);
        break;
      case 'statusUpdate': {
        const status = p.value.status;
        if (!status) return;
        const text = partsToText(status.message?.parts);
        const kind = String(p.value.metadata?.[META.kind] ?? 'status');
        if (text) this.push(tracked, kind, text, status.state);
        this.setState(tracked, status.state, text);
        break;
      }
      case 'artifactUpdate': {
        const artifact = p.value.artifact;
        if (artifact?.name === 'result') {
          tracked.result = partsToText(artifact.parts);
          tracked.resultStats = partsData(artifact.parts)[0] as Record<string, unknown> | undefined;
        }
        break;
      }
      case 'message':
        this.push(tracked, 'message', partsToText(p.value.parts), tracked.state);
        break;
    }
  }

  private applyTask(tracked: TrackedTask, task: Task): void {
    tracked.contextId = task.contextId || tracked.contextId;
    const result = task.artifacts?.find((a) => a.name === 'result');
    if (result) {
      tracked.result = partsToText(result.parts);
      tracked.resultStats = partsData(result.parts)[0] as Record<string, unknown> | undefined;
    }
    if (task.status) this.setState(tracked, task.status.state, partsToText(task.status.message?.parts));
  }

  private setState(tracked: TrackedTask, state: TaskState, text: string): void {
    const wasSettled = isSettled(tracked.state);
    tracked.state = state;
    tracked.updatedAt = new Date().toISOString();
    if (isSettled(state) && text) tracked.statusText = text;
    if (isSettled(state) && !wasSettled) this.emit('settled', tracked);
  }

  private note(tracked: TrackedTask, text: string): void {
    this.push(tracked, 'local', text, tracked.state);
  }

  private push(tracked: TrackedTask, kind: string, text: string, state: TaskState): void {
    const event: TrackedEvent = { seq: ++tracked.seq, at: new Date().toISOString(), state: stateName(state), kind, text };
    tracked.events.push(event);
    if (tracked.events.length > MAX_EVENTS) tracked.events.splice(0, tracked.events.length - MAX_EVENTS);
    tracked.updatedAt = event.at;
    this.emit('event', tracked, event);
  }
}
