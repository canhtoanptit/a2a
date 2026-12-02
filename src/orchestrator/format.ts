import { TaskState } from '@a2a-js/sdk';
import { stateName } from '../shared/protocol.js';
import type { TrackedEvent, TrackedTask, WorkerStatus } from './client.js';

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function elapsed(fromIso: string, to = Date.now()): string {
  const s = Math.max(0, Math.round((to - Date.parse(fromIso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

const time = (iso: string) => iso.slice(11, 19);

export function formatEvent(e: TrackedEvent, max = 400): string {
  const prefix = e.kind === 'text' ? 'Claude: ' : e.kind === 'tool_error' ? '⚠ ' : e.kind === 'local' ? '» ' : '';
  return `${time(e.at)}  ${prefix}${clip(e.text, max).replace(/\n+/g, ' ⏎ ')}`;
}

/** Tool-result text for an orchestrating model: state, new progress, and what to do next. */
export function formatTaskReport(t: TrackedTask, events: TrackedEvent[], maxEvents = 60): string {
  const lines: string[] = [];
  lines.push(`Task ${t.taskId} on worker "${t.worker}" (context ${t.contextId})`);
  lines.push(`State: ${stateName(t.state)} · ${elapsed(t.startedAt)} since delegated · ${t.seq} events total`);

  // The final turn's text is already the result; don't repeat it in the progress list.
  const shown = events.filter((e) => !(t.result && e.kind === 'text' && e.text.trim() === t.result.trim()));
  if (shown.length) {
    lines.push('', `Progress (${shown.length} new):`);
    if (shown.length > maxEvents) lines.push(`  … ${shown.length - maxEvents} earlier events omitted`);
    for (const e of shown.slice(-maxEvents)) lines.push(`  ${formatEvent(e)}`);
  } else if (!t.result) {
    lines.push('', 'No new progress since last check.');
  }

  switch (t.state) {
    case TaskState.TASK_STATE_COMPLETED: {
      lines.push('', 'RESULT:', t.result ?? t.statusText ?? '(no result text)');
      if (t.resultStats) lines.push('', `Stats: ${JSON.stringify(t.resultStats)}`);
      break;
    }
    case TaskState.TASK_STATE_INPUT_REQUIRED:
      lines.push('', 'THE WORKER NEEDS INPUT:', t.statusText ?? '(no question given)');
      lines.push('', `Answer with send_message(worker="${t.worker}", task_id="${t.taskId}", text=...).`);
      break;
    case TaskState.TASK_STATE_FAILED:
    case TaskState.TASK_STATE_REJECTED:
      lines.push('', `${stateName(t.state).toUpperCase()}:`, t.statusText ?? t.error ?? '(no details)');
      break;
    case TaskState.TASK_STATE_CANCELED:
      lines.push('', 'The task was canceled.');
      break;
    default:
      lines.push(
        '',
        `Still running. Call get_task_updates(task_id="${t.taskId}") to keep following it, ` +
          'send_message to steer it, or cancel_task to stop it.',
      );
      if (t.error) lines.push(`(stream note: ${t.error}; reconnecting automatically)`);
  }
  return lines.join('\n');
}

export function formatWorkerStatus(alias: string, s: WorkerStatus, host: string): string {
  const busy = s.running.length ? `busy (${s.running.length} running, ${s.queued.length} queued)` : 'idle';
  const lines = [
    `• ${alias} — online, ${busy}`,
    `    ${host} · repo ${s.repo.split('/').pop()} · model ${s.model ?? 'default'} · effort ${s.effort ?? 'default'} · permissions ${s.permissionMode}`,
    `    MCP ${s.allowMcp ? 'on' : 'off'} · per-task overrides ${s.allowOverrides ? 'allowed' : 'off'} · up ${elapsed(s.startedAt)}`,
  ];
  for (const r of s.running) {
    lines.push(`    ▸ ${r.taskId} ${r.startedAt ? elapsed(r.startedAt) : ''} — ${clip(r.prompt, 80)}${r.lastSummary ? ` [${clip(r.lastSummary, 60)}]` : ''}`);
  }
  for (const q of s.queued) lines.push(`    ◦ queued ${q.taskId} — ${clip(q.prompt, 80)}`);
  return lines.join('\n');
}

export { elapsed, clip };
