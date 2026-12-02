#!/usr/bin/env node
import { TaskState } from '@a2a-js/sdk';
import { Command, Option } from 'commander';
import readline from 'node:readline/promises';
import { decodePairing } from '../shared/pairing.js';
import { EFFORTS, stateName } from '../shared/protocol.js';
import { TaskTracker, WorkerClient, isSettled, type TrackedTask } from './client.js';
import { discoverWorkers } from './discovery.js';
import { clip, formatEvent, formatWorkerStatus } from './format.js';
import { getPeer, loadPeers, removePeer, savePeer } from './peers.js';

const clientFor = (alias: string) => new WorkerClient(alias, getPeer(alias));

function printOutcome(t: TrackedTask): void {
  console.log('');
  switch (t.state) {
    case TaskState.TASK_STATE_COMPLETED:
      console.log('──── result ────');
      console.log(t.result ?? t.statusText ?? '(no result text)');
      if (t.resultStats) {
        // Time, cost and turns are already on the "Done" line.
        const s = t.resultStats as { sessionId?: string; model?: string; effort?: string };
        const bits = [s.sessionId && `Claude session ${s.sessionId}`, s.model && `model ${s.model}`, s.effort && `effort ${s.effort}`].filter(Boolean);
        if (bits.length) console.log(`\n(${bits.join(' · ')})`);
      }
      break;
    case TaskState.TASK_STATE_INPUT_REQUIRED:
      console.log('──── worker needs input ────');
      console.log(t.statusText);
      break;
    default:
      console.log(`──── ${stateName(t.state)} ────`);
      if (t.statusText || t.error) console.log(t.statusText ?? t.error);
  }
  console.log(`\ntask ${t.taskId} · context ${t.contextId}`);
}

/** Streams a task to the terminal until it settles; on input-required, asks for a reply when interactive. */
async function follow(tracker: TaskTracker, worker: string, task: TrackedTask, quiet: boolean): Promise<void> {
  const onEvent = (t: TrackedTask, e: Parameters<typeof formatEvent>[0]) => {
    if (t.taskId !== task.taskId) return;
    if (quiet && e.kind !== 'note') return;
    console.log(formatEvent(e, process.stdout.columns ? Math.max(60, process.stdout.columns - 12) : 200));
  };
  tracker.on('event', onEvent);

  let cancelRequested = false;
  const onSigint = () => {
    if (cancelRequested || isSettled(task.state)) process.exit(130);
    cancelRequested = true;
    console.error('\nCanceling task… (Ctrl-C again to exit without waiting)');
    void tracker.cancel(worker, task.taskId).catch((err) => console.error(`cancel failed: ${err.message}`));
  };
  process.on('SIGINT', onSigint);

  try {
    for (;;) {
      while (!isSettled(task.state)) await tracker.wait(task.taskId, 60_000);
      tracker.takeUpdates(task.taskId);
      printOutcome(task);
      if (task.state !== TaskState.TASK_STATE_INPUT_REQUIRED || !process.stdin.isTTY) return;
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = (await rl.question('\nreply (empty to stop)> ')).trim();
      rl.close();
      if (!answer) return;
      await tracker.send(worker, task.taskId, answer);
    }
  } finally {
    tracker.off('event', onEvent);
    process.off('SIGINT', onSigint);
  }
}

const program = new Command('a2a-orchestrator').description('Pair with A2A workers on the LAN and delegate tasks to them.');

program
  .command('add <name> <pairing>')
  .description('pair a worker using the string printed by `a2a-worker pair` on that machine')
  .action(async (name: string, pairing: string) => {
    const info = decodePairing(pairing);
    const status = await new WorkerClient(name, info).status().catch((err) => {
      throw new Error(`Could not reach ${info.host}:${info.port}: ${err.message}. Nothing saved.`);
    });
    savePeer(name, info);
    console.log(`✓ Paired "${name}" → ${info.host}:${info.port} (${status.repo.split('/').pop()}, model ${status.model ?? 'default'}, effort ${status.effort ?? 'default'})`);
  });

program
  .command('remove <name>')
  .description('forget a paired worker')
  .action((name: string) => console.log(removePeer(name) ? `Removed "${name}".` : `No worker named "${name}".`));

program
  .command('workers')
  .description('list paired workers and their status')
  .option('--discover [seconds]', 'also browse mDNS for unpaired workers (default 3s)')
  .action(async (o) => {
    const seconds = o.discover === true ? 3 : Number(o.discover ?? 0);
    const discovered = seconds > 0 ? await discoverWorkers(seconds) : [];
    const peers = loadPeers();
    if (!Object.keys(peers).length) console.log('No paired workers.');
    for (const [alias, peer] of Object.entries(peers)) {
      try {
        console.log(formatWorkerStatus(alias, await clientFor(alias).status(), `${peer.host}:${peer.port}`));
      } catch (err) {
        console.log(`• ${alias} — unreachable at ${peer.host}:${peer.port} (${(err as Error).message})`);
      }
    }
    for (const d of discovered.filter((w) => !w.pairedAs)) console.log(`◦ ${d.name} at ${d.host}:${d.port} — advertising, not paired`);
  });

program
  .command('discover')
  .description('browse the LAN for advertising workers')
  .option('-t, --seconds <n>', 'how long to listen', (v) => Number(v), 3)
  .action(async (o) => {
    const found = await discoverWorkers(o.seconds);
    if (!found.length) console.log('No workers found (mDNS may be blocked on this network; pair with the pairing string instead).');
    for (const w of found) console.log(`${w.pairedAs ? '•' : '◦'} ${w.name} at ${w.host}:${w.port} — ${w.pairedAs ? `paired as "${w.pairedAs}"` : 'not paired'}`);
  });

program
  .command('ask <worker> <prompt...>')
  .description('delegate a task and stream its progress (Ctrl-C cancels the task)')
  .option('-c, --context <id>', 'continue an earlier conversation (context id from a previous task)')
  .option('-m, --model <model>', 'per-task model override (worker must allow overrides)')
  .addOption(new Option('-e, --effort <level>', 'per-task effort override').choices([...EFFORTS]))
  .option('-q, --quiet', 'show only status notes and the result, not every step')
  .action(async (worker: string, words: string[], o) => {
    const tracker = new TaskTracker(clientFor);
    const task = await tracker.delegate(worker, words.join(' '), { contextId: o.context, model: o.model, effort: o.effort });
    console.log(`task ${task.taskId} on "${worker}" (context ${task.contextId})`);
    await follow(tracker, worker, task, Boolean(o.quiet));
    process.exit(task.state === TaskState.TASK_STATE_COMPLETED ? 0 : 1);
  });

program
  .command('reply <worker> <taskId> <text...>')
  .description('answer a task waiting for input (or steer a running one) and follow it')
  .action(async (worker: string, taskId: string, words: string[]) => {
    const tracker = new TaskTracker(clientFor);
    const { task, mode } = await tracker.send(worker, taskId, words.join(' '));
    console.log(mode === 'follow-up' ? `task had finished; started follow-up ${task.taskId}` : `message delivered (${mode})`);
    await follow(tracker, worker, task, false);
    process.exit(0);
  });

program
  .command('cancel <worker> <taskId>')
  .description('cancel a queued or running task')
  .action(async (worker: string, taskId: string) => {
    const task = await clientFor(worker).cancel(taskId);
    console.log(`task ${taskId}: ${stateName(task.status?.state)}`);
  });

program
  .command('task <worker> <taskId>')
  .description('show a task’s state and result')
  .option('--history <n>', 'include the last n progress messages', (v) => Number(v), 0)
  .action(async (worker: string, taskId: string, o) => {
    const t = await clientFor(worker).getTask(taskId, o.history);
    console.log(`task ${t.id} · ${stateName(t.status?.state)} · context ${t.contextId}`);
    for (const m of t.history) {
      const text = m.parts.map((p) => (p.content?.$case === 'text' ? p.content.value : '')).join(' ');
      if (text) console.log(`  ${clip(text.replace(/\n+/g, ' ⏎ '), 200)}`);
    }
    const result = t.artifacts.find((a) => a.name === 'result');
    if (result) console.log(`\n${result.parts.map((p) => (p.content?.$case === 'text' ? p.content.value : '')).join('')}`);
  });

program
  .command('tasks <worker>')
  .description('list recent tasks on a worker')
  .action(async (worker: string) => {
    for (const t of await clientFor(worker).listTasks(30)) {
      console.log(`${t.id}  ${stateName(t.status?.state).padEnd(14)} ${t.status?.timestamp ?? ''}  context ${t.contextId}`);
    }
  });

program.parseAsync().catch((err) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(1);
});
