import type { ListTasksRequest, ListTasksResponse, Task } from '@a2a-js/sdk';
import {
  DefaultExecutionEventBus,
  DefaultExecutionEventBusManager,
  InMemoryTaskStore,
  type ExecutionEventBus,
  type ExecutionEventBusManager,
  type ServerCallContext,
  type TaskStore,
} from '@a2a-js/sdk/server';
import { TERMINAL_STATES } from '../shared/protocol.js';

/**
 * The SDK routes a message for a running task onto that task's existing bus
 * and requires the new execute() call to open with a `task` event, which the
 * original stream rejects as an ordering violation. When the task is live, we
 * hand the steering call a private bus instead and settle it ourselves, so
 * the running task's bus and its subscribers are never touched.
 */
export class SteeringBusManager implements ExecutionEventBusManager {
  private readonly inner = new DefaultExecutionEventBusManager();
  private readonly steeringBuses = new WeakSet<ExecutionEventBus>();

  constructor(private readonly isLive: (taskId: string) => boolean) {}

  createOrGetByTaskId(taskId: string, context?: ServerCallContext): ExecutionEventBus {
    if (this.isLive(taskId) && this.inner.getByTaskId(taskId, context)) {
      const bus = new DefaultExecutionEventBus();
      this.steeringBuses.add(bus);
      return bus;
    }
    return this.inner.createOrGetByTaskId(taskId, context);
  }

  getByTaskId(taskId: string, context?: ServerCallContext): ExecutionEventBus | undefined {
    return this.inner.getByTaskId(taskId, context);
  }

  cleanupByTaskId(taskId: string, context?: ServerCallContext): void {
    this.inner.cleanupByTaskId(taskId, context);
  }

  settleByTaskId(_taskId: string, eventBus: ExecutionEventBus): boolean {
    if (!this.steeringBuses.has(eventBus)) return false;
    eventBus.finished();
    eventBus.removeAllListeners();
    return true;
  }
}

/**
 * In-memory store with two guards: a terminal status is never replaced by a
 * non-terminal one (a late task snapshot can't revive a finished task), and
 * history keeps the first message (the original request) plus the most recent
 * `maxHistory`, since every progress update is appended to it.
 */
export class GuardedTaskStore implements TaskStore {
  constructor(
    private readonly inner: TaskStore = new InMemoryTaskStore(),
    private readonly maxHistory = 150,
  ) {}

  load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
    return this.inner.load(taskId, context);
  }

  async save(task: Task, context: ServerCallContext): Promise<void> {
    let next = task;
    const prev = await this.inner.load(task.id, context);
    const prevState = prev?.status?.state;
    const nextState = task.status?.state;
    if (prevState !== undefined && TERMINAL_STATES.has(prevState) && (nextState === undefined || !TERMINAL_STATES.has(nextState))) {
      next = { ...task, status: prev!.status };
    }
    if (next.history.length > this.maxHistory + 1) {
      next = { ...next, history: [next.history[0], ...next.history.slice(-this.maxHistory)] };
    }
    return this.inner.save(next, context);
  }

  list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
    return this.inner.list(params, context);
  }
}
