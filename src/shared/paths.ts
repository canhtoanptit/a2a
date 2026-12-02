import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Root for all local state. Override with A2A_HOME (tests, or several workers on one machine). */
export const A2A_HOME = process.env.A2A_HOME ?? path.join(os.homedir(), '.a2a');

export const paths = {
  home: A2A_HOME,
  workerConfig: path.join(A2A_HOME, 'worker.json'),
  workerState: path.join(A2A_HOME, 'worker.state.json'),
  pidFile: path.join(A2A_HOME, 'worker.pid'),
  contexts: path.join(A2A_HOME, 'contexts.json'),
  peers: path.join(A2A_HOME, 'peers.json'),
  tlsDir: path.join(A2A_HOME, 'tls'),
  cert: path.join(A2A_HOME, 'tls', 'cert.pem'),
  key: path.join(A2A_HOME, 'tls', 'key.pem'),
  logsDir: path.join(A2A_HOME, 'logs'),
  workerLog: path.join(A2A_HOME, 'logs', 'worker.log'),
  auditLog: path.join(A2A_HOME, 'logs', 'audit.jsonl'),
};

export function ensureHome(): void {
  for (const dir of [paths.home, paths.tlsDir, paths.logsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw new Error(`Cannot read ${file}: ${(err as Error).message}`);
  }
}

/** Atomic write, readable only by the current user (files hold tokens). */
export function writeJsonPrivate(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function removeIfExists(file: string): void {
  fs.rmSync(file, { force: true });
}
