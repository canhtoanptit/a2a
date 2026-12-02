import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths, readJson, writeJsonPrivate } from '../shared/paths.js';
import { DEFAULT_PORT, EFFORTS, MODEL_PATTERN, type Effort } from '../shared/protocol.js';

export interface WorkerConfig {
  /** Shown to orchestrators and advertised over mDNS. */
  name: string;
  /** Repository the worker's Claude sessions run in. */
  repo: string;
  /** Unset means Claude Code's own default. */
  model?: string;
  effort?: Effort;
  port: number;
  /** LAN interface name or address to bind; unset picks en0 / first private IPv4. */
  interface?: string;
  maxConcurrent: number;
  taskTimeoutMin: number;
  maxBudgetUsd?: number;
  permissionMode: string;
  claudeBin: string;
  token: string;
  /** Load the repo's MCP servers and claude.ai connectors. Never persisted: must be passed on every start. */
  allowMcp: boolean;
  /** Let the orchestrator pick model/effort per task. Never persisted. */
  allowOverrides: boolean;
}

/** Flags that widen what a remote orchestrator can do are opt-in per start, never remembered. */
const TRANSIENT_KEYS = ['allowMcp', 'allowOverrides'] as const;
type PersistedConfig = Omit<WorkerConfig, (typeof TRANSIENT_KEYS)[number]>;

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function loadSavedConfig(): Partial<PersistedConfig> {
  return readJson<Partial<PersistedConfig>>(paths.workerConfig, {});
}

export function saveConfig(cfg: WorkerConfig): void {
  const persisted: Record<string, unknown> = { ...cfg };
  for (const key of TRANSIENT_KEYS) delete persisted[key];
  writeJsonPrivate(paths.workerConfig, persisted);
}

export type ConfigFlags = Partial<Omit<WorkerConfig, 'token'>>;

/** Flags win over the saved config, which wins over defaults. */
export function resolveConfig(flags: ConfigFlags): WorkerConfig {
  const saved = loadSavedConfig();
  const pick = <K extends keyof PersistedConfig>(key: K, fallback: PersistedConfig[K]): PersistedConfig[K] =>
    (flags[key as keyof ConfigFlags] as PersistedConfig[K] | undefined) ?? saved[key] ?? fallback;

  const cfg: WorkerConfig = {
    name: pick('name', `${os.hostname().replace(/\.local$/, '')}-worker`),
    repo: path.resolve(pick('repo', process.cwd())),
    model: pick('model', undefined),
    effort: pick('effort', undefined),
    port: Number(pick('port', DEFAULT_PORT)),
    interface: pick('interface', undefined),
    maxConcurrent: Number(pick('maxConcurrent', 1)),
    taskTimeoutMin: Number(pick('taskTimeoutMin', 60)),
    maxBudgetUsd: pick('maxBudgetUsd', undefined),
    permissionMode: pick('permissionMode', 'auto'),
    claudeBin: pick('claudeBin', 'claude'),
    token: saved.token ?? newToken(),
    allowMcp: flags.allowMcp ?? false,
    allowOverrides: flags.allowOverrides ?? false,
  };
  validateConfig(cfg);
  return cfg;
}

export function validateConfig(cfg: WorkerConfig): void {
  if (!fs.existsSync(cfg.repo) || !fs.statSync(cfg.repo).isDirectory()) {
    throw new Error(`Repo directory does not exist: ${cfg.repo} (set it with --repo)`);
  }
  if (cfg.model && !MODEL_PATTERN.test(cfg.model)) throw new Error(`Invalid model: ${cfg.model}`);
  if (cfg.effort && !EFFORTS.includes(cfg.effort)) throw new Error(`Invalid effort: ${cfg.effort} (use ${EFFORTS.join('|')})`);
  if (!Number.isInteger(cfg.port) || cfg.port < 1024 || cfg.port > 65535) throw new Error(`Invalid port: ${cfg.port}`);
  if (!Number.isInteger(cfg.maxConcurrent) || cfg.maxConcurrent < 1) throw new Error('--max-concurrent must be >= 1');
  if (!(cfg.taskTimeoutMin > 0)) throw new Error('--task-timeout must be > 0 minutes');
  if (cfg.maxBudgetUsd !== undefined && !(Number(cfg.maxBudgetUsd) > 0)) throw new Error('--max-budget-usd must be > 0');
  if (cfg.permissionMode === 'bypassPermissions') {
    throw new Error('bypassPermissions is refused: it would give anyone with the token a full shell on this machine');
  }
}

/** Remembers which Claude session each A2A context maps to, so follow-up tasks resume it. */
export class ContextStore {
  private map: Record<string, { sessionId: string; updatedAt: string }>;

  constructor(private readonly file = paths.contexts, private readonly max = 500) {
    this.map = readJson(file, {});
  }

  get(contextId: string): string | undefined {
    return this.map[contextId]?.sessionId;
  }

  set(contextId: string, sessionId: string): void {
    if (this.map[contextId]?.sessionId === sessionId) return;
    this.map[contextId] = { sessionId, updatedAt: new Date().toISOString() };
    const entries = Object.entries(this.map);
    if (entries.length > this.max) {
      entries.sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
      this.map = Object.fromEntries(entries.slice(-this.max));
    }
    writeJsonPrivate(this.file, this.map);
  }
}
