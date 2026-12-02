#!/usr/bin/env node
import { Command, Option } from 'commander';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pickLanInterface } from '../shared/net.js';
import { encodePairing } from '../shared/pairing.js';
import { ensureHome, paths, readJson, removeIfExists } from '../shared/paths.js';
import { EFFORTS, HEALTH_PATH, STATUS_PATH } from '../shared/protocol.js';
import { certFingerprint, pinnedFetch } from '../shared/tls.js';
import type { WorkerStatus } from '../orchestrator/client.js';
import { elapsed, formatWorkerStatus } from '../orchestrator/format.js';
import { loadSavedConfig, newToken, resolveConfig, saveConfig, type ConfigFlags, type WorkerConfig } from './config.js';
import { startDaemon, type WorkerState } from './daemon.js';

const RUNTIME_ENV = 'A2A_WORKER_RUNTIME';

function readPid(): number | undefined {
  const raw = fs.existsSync(paths.pidFile) ? fs.readFileSync(paths.pidFile, 'utf8').trim() : '';
  const pid = Number(raw);
  if (!pid) return undefined;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    removeIfExists(paths.pidFile);
    removeIfExists(paths.workerState);
    return undefined;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pairingString(cfg: Pick<WorkerConfig, 'name' | 'token' | 'interface' | 'port'>): string {
  const state = readJson<WorkerState | null>(paths.workerState, null);
  if (!fs.existsSync(paths.cert)) throw new Error('No certificate yet: start the worker once first (a2a-worker start).');
  const host = state?.host ?? pickLanInterface(cfg.interface).address;
  const port = state?.port ?? cfg.port;
  return encodePairing({ name: cfg.name, host, port, token: cfg.token, fingerprint: certFingerprint(fs.readFileSync(paths.cert, 'utf8')) });
}

async function fetchStatus(cfg: WorkerConfig, state: WorkerState): Promise<WorkerStatus> {
  const f = pinnedFetch(state.fingerprint, { authorization: `Bearer ${cfg.token}` });
  const res = await f(`${state.url}${STATUS_PATH}`, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as WorkerStatus;
}

async function runForeground(cfg: WorkerConfig): Promise<void> {
  ensureHome();
  fs.writeFileSync(paths.pidFile, String(process.pid), { mode: 0o600 });
  let daemon;
  try {
    daemon = await startDaemon(cfg);
  } catch (err) {
    removeIfExists(paths.pidFile);
    const e = err as NodeJS.ErrnoException;
    console.error(e.code === 'EADDRINUSE' ? `Port ${cfg.port} is already in use (choose another with --port).` : `Failed to start: ${e.message}`);
    process.exit(1);
  }
  const shutdown = async (signal: string) => {
    await daemon.close(signal);
    removeIfExists(paths.pidFile);
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

async function startDetached(cfg: WorkerConfig): Promise<void> {
  ensureHome();
  const logFd = fs.openSync(paths.workerLog, 'a', 0o600);
  const logStart = fs.statSync(paths.workerLog).size;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '__run'], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, [RUNTIME_ENV]: JSON.stringify({ allowMcp: cfg.allowMcp, allowOverrides: cfg.allowOverrides }) },
  });
  child.unref();
  fs.closeSync(logFd);

  for (let i = 0; i < 100; i++) {
    await sleep(200);
    const state = readJson<WorkerState | null>(paths.workerState, null);
    if (state && state.pid === child.pid) {
      const health = await pinnedFetch(state.fingerprint)(`${state.url}${HEALTH_PATH}`, { signal: AbortSignal.timeout(3000) }).catch(() => undefined);
      if (health?.ok) {
        printStarted(cfg, state);
        return;
      }
    }
    if (child.pid && !isAlive(child.pid)) break;
  }
  const tail = fs.readFileSync(paths.workerLog, 'utf8').slice(logStart).trim();
  console.error(`Worker failed to start.${tail ? `\n--- log ---\n${tail}` : ''}`);
  process.exit(1);
}

function printStarted(cfg: WorkerConfig, state: WorkerState): void {
  console.log(`✓ Worker "${cfg.name}" running (pid ${state.pid})`);
  console.log(`  listening  ${state.url}  (${state.interface}, LAN only)`);
  console.log(`  repo       ${cfg.repo}`);
  console.log(`  claude     model ${cfg.model ?? 'default'} · effort ${cfg.effort ?? 'default'} · permissions ${cfg.permissionMode}`);
  console.log(`  policy     MCP ${cfg.allowMcp ? 'ON' : 'off'} · overrides ${cfg.allowOverrides ? 'ON' : 'off'} · ${cfg.maxConcurrent} at a time · ${cfg.taskTimeoutMin}m timeout`);
  console.log(`  logs       ${paths.workerLog}`);
  console.log('');
  console.log('Pair an orchestrator (run on the orchestrator machine):');
  console.log(`  a2a-orchestrator add ${cfg.name} '${pairingString(cfg)}'`);
}

async function stop(): Promise<boolean> {
  const pid = readPid();
  if (!pid) return false;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 100 && isAlive(pid); i++) await sleep(250);
  if (isAlive(pid)) {
    console.error(`Worker ${pid} did not stop in 25s; killing it.`);
    process.kill(pid, 'SIGKILL');
  }
  removeIfExists(paths.pidFile);
  removeIfExists(paths.workerState);
  return true;
}

/** Commander options → config flags. `--model default` / `--effort default` clear a saved value back to Claude Code's default. */
function resolveFromOptions(o: Record<string, any>): WorkerConfig {
  const flags: ConfigFlags = {
    name: o.name,
    repo: o.repo,
    model: o.model === 'default' ? undefined : o.model,
    effort: o.effort === 'default' ? undefined : o.effort,
    port: o.port,
    interface: o.interface,
    maxConcurrent: o.maxConcurrent,
    taskTimeoutMin: o.taskTimeout,
    maxBudgetUsd: o.maxBudgetUsd,
    permissionMode: o.permissionMode,
    claudeBin: o.claudeBin,
    allowMcp: o.allowMcp,
    allowOverrides: o.allowOverrides,
  };
  const cfg = resolveConfig(Object.fromEntries(Object.entries(flags).filter(([, v]) => v !== undefined)) as ConfigFlags);
  if (o.model === 'default') cfg.model = undefined;
  if (o.effort === 'default') cfg.effort = undefined;
  return cfg;
}

function addStartOptions(cmd: Command): Command {
  return cmd
    .option('--repo <path>', 'repository the worker runs in (default: the current directory, then remembered)')
    .option('--model <model>', "Claude model: alias (opus, sonnet, haiku, fable) or full id; 'default' to clear")
    .addOption(new Option('--effort <level>', "reasoning effort; 'default' to clear").choices([...EFFORTS, 'default']))
    .option('--name <name>', 'worker name shown to orchestrators')
    .option('--port <port>', 'port to listen on (default 41241)', (v) => Number(v))
    .option('--interface <name|ip>', 'LAN interface to bind (default: en0 / first private IPv4)')
    .option('--max-concurrent <n>', 'tasks run at once; others queue (default 1)', (v) => Number(v))
    .option('--task-timeout <minutes>', 'per-task time limit (default 60)', (v) => Number(v))
    .option('--max-budget-usd <usd>', 'per-session spend cap passed to Claude', (v) => Number(v))
    .addOption(new Option('--permission-mode <mode>', 'Claude permission mode (default auto)').choices(['auto', 'acceptEdits', 'default', 'dontAsk', 'plan']))
    .option('--claude-bin <path>', 'claude executable (default: claude on PATH)')
    .option('--allow-mcp', "load the repo's MCP servers and claude.ai connectors (off unless passed on each start)")
    .option('--allow-overrides', 'let the orchestrator choose model/effort per task (off unless passed on each start)');
}

const program = new Command('a2a-worker').description('Run this machine as an A2A worker that executes delegated tasks with Claude Code.');

addStartOptions(program.command('start').description('start the worker in the background'))
  .option('--foreground', 'run in this terminal instead of the background')
  .action(async (o) => {
    const pid = readPid();
    if (pid) {
      console.error(`Worker already running (pid ${pid}). Use \`a2a-worker restart\` to apply new options.`);
      process.exit(1);
    }
    const cfg = resolveFromOptions(o);
    saveConfig(cfg);
    if (o.foreground) await runForeground(cfg);
    else await startDetached(cfg);
  });

addStartOptions(program.command('restart').description('stop, then start with the saved options plus any given here')).action(async (o) => {
  const cfg = resolveFromOptions(o); // validate before stopping
  if (await stop()) console.log('Stopped previous worker.');
  saveConfig(cfg);
  await startDetached(cfg);
});

program
  .command('stop')
  .description('stop the worker; running tasks are canceled')
  .action(async () => {
    console.log((await stop()) ? 'Worker stopped.' : 'Worker is not running.');
  });

program
  .command('status')
  .description('show whether the worker is running and what it is doing')
  .option('--json', 'machine-readable output')
  .action(async (o) => {
    const pid = readPid();
    const state = readJson<WorkerState | null>(paths.workerState, null);
    if (!pid || !state) {
      const saved = loadSavedConfig();
      console.log(o.json ? JSON.stringify({ up: false }) : `Worker is not running.${saved.repo ? ` (last config: ${saved.repo}, model ${saved.model ?? 'default'}, effort ${saved.effort ?? 'default'})` : ''}`);
      return;
    }
    const cfg = resolveConfig({});
    try {
      const status = await fetchStatus(cfg, state);
      if (o.json) console.log(JSON.stringify({ up: true, ...status }, null, 2));
      else {
        console.log(formatWorkerStatus(state.name, status, `${state.host}:${state.port}`));
        console.log(`    pid ${pid} · started ${elapsed(state.startedAt)} ago · logs ${paths.workerLog}`);
      }
    } catch (err) {
      console.log(`Worker process ${pid} is running but not answering on ${state.url}: ${(err as Error).message}`);
      process.exitCode = 1;
    }
  });

program
  .command('logs')
  .description('show the worker log')
  .option('-f, --follow', 'keep printing new lines')
  .option('-n, --lines <n>', 'number of lines', '50')
  .action((o) => {
    if (!fs.existsSync(paths.workerLog)) return console.log('No log yet.');
    spawn('tail', ['-n', String(o.lines), ...(o.follow ? ['-f'] : []), paths.workerLog], { stdio: 'inherit' });
  });

program
  .command('pair')
  .description('print the pairing string an orchestrator needs (address + token + certificate fingerprint)')
  .action(() => {
    const saved = loadSavedConfig();
    if (!saved.token) throw new Error('Worker not configured yet: run `a2a-worker start` first.');
    const cfg = resolveConfig({});
    console.log(pairingString(cfg));
    console.error(`\nOn the orchestrator machine:\n  a2a-orchestrator add ${cfg.name} '<the string above>'\nTreat it like a password: it lets the holder run tasks on this machine.`);
  });

program
  .command('rotate-token')
  .description('issue a new token; every paired orchestrator must pair again')
  .action(() => {
    const cfg = resolveConfig({});
    cfg.token = newToken();
    saveConfig(cfg);
    const pid = readPid();
    if (pid) process.kill(pid, 'SIGHUP');
    console.log(`New token issued${pid ? ' and loaded by the running worker' : ''}. New pairing string:`);
    console.log(pairingString(cfg));
  });

program.command('__run', { hidden: true }).action(async () => {
  const runtime = JSON.parse(process.env[RUNTIME_ENV] ?? '{}') as Pick<ConfigFlags, 'allowMcp' | 'allowOverrides'>;
  await runForeground(resolveConfig(runtime));
});

program.parseAsync().catch((err) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(1);
});
