import fs from 'node:fs';
import { paths } from './paths.js';

type Level = 'info' | 'warn' | 'error';

function write(level: Level, msg: string, extra?: Record<string, unknown>): void {
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`;
  (level === 'info' ? console.log : console.error)(line);
}

export const log = {
  info: (msg: string, extra?: Record<string, unknown>) => write('info', msg, extra),
  warn: (msg: string, extra?: Record<string, unknown>) => write('warn', msg, extra),
  error: (msg: string, extra?: Record<string, unknown>) => write('error', msg, extra),
};

export type Logger = typeof log;

/** Append-only record of who asked the worker to do what. */
export function audit(event: string, data: Record<string, unknown>): void {
  try {
    fs.appendFileSync(paths.auditLog, JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\n', { mode: 0o600 });
  } catch (err) {
    log.warn('audit write failed', { error: (err as Error).message });
  }
}

export type AuditFn = typeof audit;
