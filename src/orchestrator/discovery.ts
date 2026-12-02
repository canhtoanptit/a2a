import { Bonjour } from 'bonjour-service';
import { mdnsOptions, pickLanInterface } from '../shared/net.js';
import { MDNS_TYPE } from '../shared/protocol.js';
import { normalizeFingerprint } from '../shared/tls.js';
import { loadPeers, updatePeerAddress } from './peers.js';

export interface DiscoveredWorker {
  name: string;
  host: string;
  port: number;
  fingerprint: string;
  /** Alias of the paired worker with the same certificate, if any. */
  pairedAs?: string;
}

/** Browses mDNS for workers. The token is never advertised, so discovery alone grants nothing. */
export async function discoverWorkers(seconds = 2): Promise<DiscoveredWorker[]> {
  // Ask on the LAN interface; multicast-dns's own default may be the VPN.
  let opts: object | undefined;
  try {
    opts = mdnsOptions(pickLanInterface());
  } catch {
    opts = undefined;
  }
  const bonjour = new Bonjour(opts as ConstructorParameters<typeof Bonjour>[0]);
  const found = new Map<string, DiscoveredWorker>();
  const browser = bonjour.find({ type: MDNS_TYPE }, (svc) => {
    const txt = (svc.txt ?? {}) as Record<string, string>;
    const host = txt.ip || svc.addresses?.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || svc.host;
    if (!host || !txt.fp) return;
    found.set(`${host}:${svc.port}`, { name: svc.name, host, port: svc.port, fingerprint: normalizeFingerprint(txt.fp) });
  });
  await new Promise((r) => setTimeout(r, seconds * 1000));
  browser.stop();
  bonjour.destroy();

  // Match by pinned certificate, and follow paired workers whose address changed.
  const peers = Object.entries(loadPeers());
  const result = [...found.values()];
  for (const w of result) {
    const match = peers.find(([, p]) => p.fingerprint === w.fingerprint);
    if (!match) continue;
    const [alias, peer] = match;
    w.pairedAs = alias;
    if (peer.host !== w.host || peer.port !== w.port) updatePeerAddress(alias, w.host, w.port);
  }
  return result;
}
