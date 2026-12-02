import { DefaultRequestHandler, type User } from '@a2a-js/sdk/server';
import { agentCardHandler, jsonRpcHandler, restHandler } from '@a2a-js/sdk/server/express';
import { Bonjour } from 'bonjour-service';
import express, { type NextFunction, type Request, type Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import { audit, log } from '../shared/log.js';
import { isAllowedPeer, mdnsOptions, normalizeRemote, pickLanInterface, type LanInterface } from '../shared/net.js';
import { ensureHome, paths, removeIfExists, writeJsonPrivate } from '../shared/paths.js';
import { HEALTH_PATH, JSONRPC_PATH, MDNS_TYPE, REST_PATH, STATUS_PATH } from '../shared/protocol.js';
import { ensureCert } from '../shared/tls.js';
import { AGENT_VERSION, buildAgentCard } from './agent-card.js';
import { GuardedTaskStore, SteeringBusManager } from './bus.js';
import { ContextStore, loadSavedConfig, type WorkerConfig } from './config.js';
import { ClaudeCodeExecutor, type PeerUser } from './executor.js';

export interface WorkerState {
  pid: number;
  name: string;
  url: string;
  host: string;
  port: number;
  interface: string;
  fingerprint: string;
  startedAt: string;
}

class OrchestratorUser implements User, PeerUser {
  constructor(readonly peer: string) {}
  get isAuthenticated(): boolean {
    return true;
  }
  /** Constant, so tasks stay visible to the orchestrator even if its DHCP address changes. */
  get userName(): string {
    return 'orchestrator';
  }
}

function tokensEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface Daemon {
  state: WorkerState;
  close(reason?: string): Promise<void>;
}

export async function startDaemon(cfg: WorkerConfig): Promise<Daemon> {
  ensureHome();
  const iface: LanInterface = pickLanInterface(cfg.interface);
  const tls = ensureCert(paths.cert, paths.key, `a2a-worker ${cfg.name}`);
  const baseUrl = `https://${iface.address}:${cfg.port}`;
  let token = cfg.token;

  const executor = new ClaudeCodeExecutor({
    repo: cfg.repo,
    claudeBin: cfg.claudeBin,
    model: cfg.model,
    effort: cfg.effort,
    permissionMode: cfg.permissionMode,
    allowMcp: cfg.allowMcp,
    allowOverrides: cfg.allowOverrides,
    maxBudgetUsd: cfg.maxBudgetUsd,
    taskTimeoutMs: cfg.taskTimeoutMin * 60_000,
    maxConcurrent: cfg.maxConcurrent,
    contexts: new ContextStore(),
    log,
    audit,
  });
  const card = buildAgentCard(cfg, baseUrl);
  const requestHandler = new DefaultRequestHandler(
    card,
    new GuardedTaskStore(),
    executor,
    new SteeringBusManager((taskId) => executor.isLive(taskId)),
  );
  const startedAt = new Date().toISOString();

  const app = express();
  app.disable('x-powered-by');
  // Defence in depth: the connection handler below already drops non-LAN peers.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isAllowedPeer(req.socket.remoteAddress, iface)) return next();
    res.status(403).json({ error: 'forbidden' });
  });
  app.get(HEALTH_PATH, (_req, res) => {
    res.json({ ok: true, name: cfg.name, version: AGENT_VERSION });
  });
  app.use('/.well-known/agent-card.json', agentCardHandler({ agentCardProvider: requestHandler }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (given && tokensEqual(given, token)) return next();
    const peer = normalizeRemote(req.socket.remoteAddress);
    audit('auth.fail', { peer, path: req.path });
    log.warn(`rejected unauthenticated request from ${peer} to ${req.path}`);
    res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
  });

  app.get(STATUS_PATH, (_req, res) => {
    res.json({
      name: cfg.name,
      version: AGENT_VERSION,
      pid: process.pid,
      startedAt,
      url: baseUrl,
      repo: cfg.repo,
      model: cfg.model ?? null,
      effort: cfg.effort ?? null,
      permissionMode: cfg.permissionMode,
      allowMcp: cfg.allowMcp,
      allowOverrides: cfg.allowOverrides,
      maxConcurrent: cfg.maxConcurrent,
      taskTimeoutMin: cfg.taskTimeoutMin,
      maxBudgetUsd: cfg.maxBudgetUsd ?? null,
      ...executor.statusInfo(),
    });
  });

  const userBuilder = async (req: Request) => new OrchestratorUser(normalizeRemote(req.socket.remoteAddress) ?? 'unknown');
  app.use(JSONRPC_PATH, jsonRpcHandler({ requestHandler, userBuilder }));
  app.use(REST_PATH, restHandler({ requestHandler, userBuilder }));

  const server = https.createServer({ key: tls.key, cert: tls.cert, minVersion: 'TLSv1.2' }, app);
  // Drop anything outside the LAN subnet before the TLS handshake.
  server.on('connection', (socket) => {
    if (!isAllowedPeer(socket.remoteAddress, iface)) {
      audit('conn.reject', { peer: normalizeRemote(socket.remoteAddress) });
      socket.destroy();
    }
  });
  server.on('tlsClientError', (err) => log.warn('TLS client error', { error: err.message }));

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, iface.address, () => {
      server.off('error', reject);
      resolve();
    });
  });

  let bonjour: Bonjour | undefined;
  try {
    bonjour = new Bonjour(mdnsOptions(iface) as ConstructorParameters<typeof Bonjour>[0], (err: Error) => log.warn('mDNS error', { error: err.message }));
    bonjour.publish({
      name: cfg.name,
      type: MDNS_TYPE,
      port: cfg.port,
      disableIPv6: true,
      txt: { ip: iface.address, fp: tls.fingerprint, v: AGENT_VERSION },
    });
  } catch (err) {
    log.warn('mDNS advertising unavailable; orchestrators must pair with the pairing string', { error: (err as Error).message });
  }

  const state: WorkerState = {
    pid: process.pid,
    name: cfg.name,
    url: baseUrl,
    host: iface.address,
    port: cfg.port,
    interface: iface.name,
    fingerprint: tls.fingerprint,
    startedAt,
  };
  writeJsonPrivate(paths.workerState, state);
  audit('worker.start', { ...state, repo: cfg.repo, model: cfg.model, effort: cfg.effort, allowMcp: cfg.allowMcp, allowOverrides: cfg.allowOverrides });
  log.info(`worker "${cfg.name}" listening on ${baseUrl} (${iface.name}, peers from ${iface.cidr})`, {
    repo: cfg.repo,
    model: cfg.model ?? 'default',
    effort: cfg.effort ?? 'default',
    permissionMode: cfg.permissionMode,
    allowMcp: cfg.allowMcp,
    allowOverrides: cfg.allowOverrides,
  });

  const reloadToken = () => {
    const saved = loadSavedConfig().token;
    if (saved && saved !== token) {
      token = saved;
      log.info('token reloaded');
    }
  };
  process.on('SIGHUP', reloadToken);

  let closing: Promise<void> | undefined;
  const close = (reason = 'stop requested') =>
    (closing ??= (async () => {
      log.info(`shutting down: ${reason}`);
      process.off('SIGHUP', reloadToken);
      await executor.shutdown();
      await new Promise<void>((resolve) => (bonjour ? bonjour.unpublishAll(() => resolve()) : resolve()));
      bonjour?.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeIfExists(paths.workerState);
      audit('worker.stop', { pid: process.pid, reason });
      log.info('stopped');
    })());

  return { state, close };
}
