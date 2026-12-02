import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import { mapClaudeEvent, type ClaudeEvent, type Progress, type TurnResult } from './event-map.js';

export interface SessionOptions {
  claudeBin: string;
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode: string;
  resumeSessionId?: string;
  allowMcp: boolean;
  maxBudgetUsd?: number;
  appendSystemPrompt?: string;
}

export interface SessionOutcome {
  sessionId?: string;
  /** Last `result` event; a session can emit several (e.g. after background tasks finish). */
  lastResult?: TurnResult;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
  interrupted: boolean;
}

/**
 * Variables a parent Claude Code session sets for its own children. If the
 * daemon was started from inside Claude Code they would leak into the worker's
 * sessions and make them behave like nested subprocesses (or pin the effort).
 */
const INHERITED_ENV_DENYLIST = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SSE_PORT',
];

export function workerEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of INHERITED_ENV_DENYLIST) delete env[key];
  return env;
}

export function buildClaudeArgs(opts: SessionOptions): string[] {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', opts.permissionMode,
    // Headless: anything that would need a human approval is denied instead of hanging.
    '--permission-prompts', 'none',
  ];
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.resumeSessionId) args.push('--resume', opts.resumeSessionId);
  // Without --mcp-config this loads no MCP servers at all: no project .mcp.json, no claude.ai connectors.
  if (!opts.allowMcp) args.push('--strict-mcp-config');
  if (opts.maxBudgetUsd) args.push('--max-budget-usd', String(opts.maxBudgetUsd));
  if (opts.appendSystemPrompt) args.push('--append-system-prompt', opts.appendSystemPrompt);
  return args;
}

/**
 * One headless Claude Code process. Input stays open so the orchestrator can
 * steer mid-turn; it is closed once a turn ends with nothing queued, after
 * which the process finishes any background work and exits. Exit, not the
 * first `result`, is the end of the session.
 */
export class ClaudeSession extends EventEmitter<{ progress: [Progress] }> {
  readonly done: Promise<SessionOutcome>;
  sessionId?: string;
  lastResult?: TurnResult;
  interrupted = false;

  private child?: ChildProcessWithoutNullStreams;
  private inputOpen = false;
  private exited = false;
  private stderrLines: string[] = [];
  private timers: NodeJS.Timeout[] = [];
  private resolveDone!: (outcome: SessionOutcome) => void;

  constructor(private readonly opts: SessionOptions) {
    super();
    this.done = new Promise((resolve) => (this.resolveDone = resolve));
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** True while new messages can still be injected into the running process. */
  get acceptingInput(): boolean {
    return this.inputOpen && !this.exited;
  }

  start(prompt: string): void {
    const child = spawn(this.opts.claudeBin, buildClaudeArgs(this.opts), {
      cwd: this.opts.cwd,
      env: workerEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      // Own process group, so cancel can take down the shell commands Claude started too.
      detached: true,
    });
    this.child = child;
    this.inputOpen = true;

    child.on('error', (err) => {
      this.stderrLines.push(String(err));
      this.finish(null, null);
    });
    child.on('close', (code, signal) => this.finish(code, signal));
    child.stdin.on('error', () => (this.inputOpen = false));

    readline.createInterface({ input: child.stdout }).on('line', (line) => this.handleLine(line));
    readline.createInterface({ input: child.stderr }).on('line', (line) => {
      this.stderrLines.push(line);
      if (this.stderrLines.length > 30) this.stderrLines.shift();
    });

    this.writeUser(prompt);
  }

  /** Injects a user message into the live session. Returns false once input is closed. */
  send(text: string): boolean {
    if (!this.acceptingInput) return false;
    this.writeUser(text);
    return true;
  }

  endInput(): void {
    if (!this.inputOpen) return;
    this.inputOpen = false;
    this.child?.stdin.end();
  }

  /** SIGINT (Claude aborts the turn cleanly), then SIGTERM, then SIGKILL to the whole process group. */
  interrupt(graceMs = 5000): void {
    if (!this.child || this.exited) return;
    this.interrupted = true;
    this.endInput();
    this.child.kill('SIGINT');
    this.timers.push(setTimeout(() => this.signalGroup('SIGTERM'), graceMs));
    this.timers.push(setTimeout(() => this.signalGroup('SIGKILL'), graceMs * 2));
  }

  private signalGroup(signal: NodeJS.Signals): void {
    if (!this.child?.pid || this.exited) return;
    try {
      process.kill(-this.child.pid, signal);
    } catch {
      this.child.kill(signal);
    }
  }

  private writeUser(text: string): void {
    this.child?.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let event: ClaudeEvent;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    for (const p of mapClaudeEvent(event, this.opts.cwd)) {
      if (p.kind === 'init' && p.sessionId) this.sessionId = p.sessionId;
      if (p.kind === 'result') {
        this.lastResult = p.result;
        if (p.result.sessionId) this.sessionId = p.result.sessionId;
        if (p.result.queuedTurns === 0) this.endInput();
      }
      this.emit('progress', p);
    }
  }

  private finish(exitCode: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.inputOpen = false;
    for (const t of this.timers) clearTimeout(t);
    this.resolveDone({
      sessionId: this.sessionId,
      lastResult: this.lastResult,
      exitCode,
      signal,
      stderrTail: this.stderrLines.join('\n'),
      interrupted: this.interrupted,
    });
  }
}
