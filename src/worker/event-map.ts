import path from 'node:path';
import { NEEDS_INPUT_MARKER } from '../shared/protocol.js';

/** One line of `claude -p --output-format stream-json --verbose`. Only the fields we read are typed. */
export interface ClaudeEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  parent_tool_use_id?: string | null;
  message?: { content?: Array<Record<string, any>> | string };
  [key: string]: any;
}

export type Progress =
  | { kind: 'init'; sessionId: string; model: string; permissionMode: string; mcpServers: string[] }
  | { kind: 'text'; text: string; subagent: boolean }
  | { kind: 'tool'; id: string; tool: string; summary: string; input: unknown; subagent: boolean }
  | { kind: 'tool_error'; id: string; preview: string; subagent: boolean }
  | { kind: 'result'; result: TurnResult };

export interface TurnResult {
  ok: boolean;
  subtype: string;
  text: string;
  sessionId: string;
  costUsd?: number;
  durationMs?: number;
  numTurns?: number;
  terminalReason?: string;
  /** User messages already queued for another turn in the same process. */
  queuedTurns: number;
  permissionDenials: number;
}

const MAX_SUMMARY = 160;

function clip(s: string, max = MAX_SUMMARY): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function rel(p: unknown, cwd?: string): string {
  if (typeof p !== 'string') return '';
  return cwd && p.startsWith(cwd + path.sep) ? p.slice(cwd.length + 1) : p;
}

/** Short human-readable line for a tool call, e.g. `Bash: git log -5` or `Read system-index.yml`. */
export function summarizeTool(name: string, input: Record<string, any> = {}, cwd?: string): string {
  switch (name) {
    case 'Bash':
      return clip(`Bash: ${input.command ?? ''}`);
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return clip(`${name} ${rel(input.file_path ?? input.notebook_path, cwd)}`);
    case 'Grep':
      return clip(`Grep "${input.pattern ?? ''}"${input.path ? ` in ${rel(input.path, cwd)}` : ''}${input.glob ? ` (${input.glob})` : ''}`);
    case 'Glob':
      return clip(`Glob ${input.pattern ?? ''}${input.path ? ` in ${rel(input.path, cwd)}` : ''}`);
    case 'Task':
    case 'Agent':
      return clip(`Subagent: ${input.description ?? input.subagent_type ?? ''}`);
    case 'WebFetch':
      return clip(`WebFetch ${input.url ?? ''}`);
    case 'WebSearch':
      return clip(`WebSearch "${input.query ?? ''}"`);
    case 'TodoWrite':
      return 'Update todo list';
    case 'Skill':
      return clip(`Skill ${input.skill ?? ''}`);
    default:
      return name.startsWith('mcp__') ? clip(`MCP ${name.slice(5).replace('__', '.')}`) : name;
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n');
  return '';
}

export function mapClaudeEvent(ev: ClaudeEvent, cwd?: string): Progress[] {
  const subagent = Boolean(ev.parent_tool_use_id);
  switch (ev.type) {
    case 'system':
      if (ev.subtype !== 'init') return [];
      return [
        {
          kind: 'init',
          sessionId: ev.session_id ?? '',
          model: ev.model ?? '',
          permissionMode: ev.permissionMode ?? '',
          mcpServers: (ev.mcp_servers ?? []).map((s: { name?: string }) => s.name ?? String(s)),
        },
      ];
    case 'assistant': {
      const out: Progress[] = [];
      const content = Array.isArray(ev.message?.content) ? ev.message.content : [];
      for (const block of content) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          out.push({ kind: 'text', text: block.text, subagent });
        } else if (block.type === 'tool_use') {
          out.push({
            kind: 'tool',
            id: block.id,
            tool: block.name,
            summary: summarizeTool(block.name, block.input, cwd),
            input: block.input,
            subagent,
          });
        }
      }
      return out;
    }
    case 'user': {
      const content = Array.isArray(ev.message?.content) ? ev.message.content : [];
      return content
        .filter((b) => b.type === 'tool_result' && b.is_error)
        .map((b) => ({ kind: 'tool_error' as const, id: b.tool_use_id, preview: clip(toolResultText(b.content), 300), subagent }));
    }
    case 'result':
      return [
        {
          kind: 'result',
          result: {
            ok: ev.subtype === 'success' && !ev.is_error,
            subtype: ev.subtype ?? 'unknown',
            text: typeof ev.result === 'string' ? ev.result : '',
            sessionId: ev.session_id ?? '',
            costUsd: ev.total_cost_usd,
            durationMs: ev.duration_ms,
            numTurns: ev.num_turns,
            terminalReason: ev.terminal_reason,
            queuedTurns: ev.queued_turn_count ?? 0,
            permissionDenials: Array.isArray(ev.permission_denials) ? ev.permission_denials.length : 0,
          },
        },
      ];
    default:
      return [];
  }
}

/** If the worker ended its turn asking for input, returns the question; otherwise undefined. */
export function extractNeedsInput(text: string): string | undefined {
  const idx = text.indexOf(NEEDS_INPUT_MARKER);
  if (idx === -1) return undefined;
  // Only honour the marker at the start of a line, so quoting it mid-sentence doesn't trigger.
  if (idx > 0 && text[idx - 1] !== '\n') return undefined;
  return text.slice(idx + NEEDS_INPUT_MARKER.length).trim() || 'The worker needs more input to continue.';
}
