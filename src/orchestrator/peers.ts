import type { PairingInfo } from '../shared/pairing.js';
import { paths, readJson, writeJsonPrivate } from '../shared/paths.js';

export interface PeerEntry extends PairingInfo {
  addedAt: string;
}

type PeerFile = { workers: Record<string, PeerEntry> };

export function loadPeers(): Record<string, PeerEntry> {
  return readJson<PeerFile>(paths.peers, { workers: {} }).workers;
}

function save(workers: Record<string, PeerEntry>): void {
  writeJsonPrivate(paths.peers, { workers });
}

export function savePeer(alias: string, info: PairingInfo): PeerEntry {
  const workers = loadPeers();
  const entry = { ...info, addedAt: new Date().toISOString() };
  workers[alias] = entry;
  save(workers);
  return entry;
}

export function removePeer(alias: string): boolean {
  const workers = loadPeers();
  if (!workers[alias]) return false;
  delete workers[alias];
  save(workers);
  return true;
}

/** A worker's address changed (DHCP) but its pinned certificate is the same: safe to follow it. */
export function updatePeerAddress(alias: string, host: string, port: number): void {
  const workers = loadPeers();
  if (!workers[alias]) return;
  workers[alias] = { ...workers[alias], host, port };
  save(workers);
}

export function getPeer(alias: string): PeerEntry {
  const workers = loadPeers();
  const entry = workers[alias];
  if (!entry) {
    const known = Object.keys(workers);
    throw new Error(
      `Unknown worker "${alias}". ${known.length ? `Paired workers: ${known.join(', ')}.` : 'No workers paired yet.'} ` +
        'Pair one with: a2a-orchestrator add <name> "<pairing string from `a2a-worker pair`>"',
    );
  }
  return entry;
}
