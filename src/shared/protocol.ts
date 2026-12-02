import { randomUUID } from 'node:crypto';
import { Role, TaskState, type Message, type Part } from '@a2a-js/sdk';

export const DEFAULT_PORT = 41241;
/** mDNS service type, advertised as _a2a-claude._tcp. */
export const MDNS_TYPE = 'a2a-claude';
export const JSONRPC_PATH = '/a2a/jsonrpc';
export const REST_PATH = '/a2a/rest';
export const STATUS_PATH = '/admin/status';
export const HEALTH_PATH = '/healthz';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
export const MODEL_PATTERN = /^[a-z0-9][a-z0-9.\-_[\]]{1,80}$/i;

/** A worker turn ending with this marker moves the task to input-required. */
export const NEEDS_INPUT_MARKER = 'NEEDS_INPUT:';

/** Metadata keys carried on A2A messages and events. */
export const META = {
  /** Per-task model override (message metadata; honoured only with --allow-overrides). */
  model: 'claude/model',
  effort: 'claude/effort',
  /** Kind of progress on a working status update: init | text | tool | tool_error | note. */
  kind: 'claude/kind',
} as const;

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
]);

export const INTERRUPTED_STATES: ReadonlySet<TaskState> = new Set([
  TaskState.TASK_STATE_INPUT_REQUIRED,
  TaskState.TASK_STATE_AUTH_REQUIRED,
]);

export function stateName(state: TaskState | undefined): string {
  if (state === undefined) return 'unknown';
  return (TaskState[state] ?? 'unknown').replace(/^TASK_STATE_/, '').toLowerCase().replace(/_/g, '-');
}

export function textPart(text: string, metadata: Record<string, unknown> = {}): Part {
  return { content: { $case: 'text', value: text }, mediaType: 'text/plain', filename: '', metadata };
}

export function dataPart(value: unknown, metadata: Record<string, unknown> = {}): Part {
  return { content: { $case: 'data', value }, mediaType: 'application/json', filename: '', metadata };
}

export function newMessage(
  role: Role,
  parts: Part[],
  ids: { taskId?: string; contextId?: string } = {},
  metadata: Record<string, unknown> = {},
): Message {
  return {
    messageId: randomUUID(),
    taskId: ids.taskId ?? '',
    contextId: ids.contextId ?? '',
    role,
    parts,
    metadata,
    extensions: [],
    referenceTaskIds: [],
  };
}

export function agentMessage(text: string, ids: { taskId: string; contextId: string }, extra: Part[] = []): Message {
  return newMessage(Role.ROLE_AGENT, [textPart(text), ...extra], ids);
}

export function partsToText(parts: Part[] | undefined): string {
  return (parts ?? [])
    .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
    .filter(Boolean)
    .join('\n');
}

export function partsData(parts: Part[] | undefined): unknown[] {
  return (parts ?? []).filter((p) => p.content?.$case === 'data').map((p) => (p.content as { value: unknown }).value);
}
