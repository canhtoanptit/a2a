import { normalizeFingerprint } from './tls.js';

/** Everything an orchestrator needs to reach one worker: where it is, how to authenticate, which cert to trust. */
export interface PairingInfo {
  name: string;
  host: string;
  port: number;
  token: string;
  fingerprint: string;
}

const SCHEME = 'a2a:';

export function encodePairing(info: PairingInfo): string {
  const q = new URLSearchParams({ name: info.name, token: info.token, fp: `sha256:${normalizeFingerprint(info.fingerprint)}` });
  return `a2a://${info.host}:${info.port}/?${q.toString()}`;
}

export function decodePairing(raw: string): PairingInfo {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('Pairing string is not a valid a2a:// URL');
  }
  if (url.protocol !== SCHEME) throw new Error(`Pairing string must start with a2a:// (got ${url.protocol}//)`);
  const token = url.searchParams.get('token');
  const fp = url.searchParams.get('fp');
  const port = Number(url.port);
  if (!url.hostname || !Number.isInteger(port) || port <= 0) throw new Error('Pairing string is missing host:port');
  if (!token) throw new Error('Pairing string is missing token');
  if (!fp) throw new Error('Pairing string is missing fp (certificate fingerprint)');
  const fingerprint = normalizeFingerprint(fp);
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error('Pairing fingerprint must be a SHA-256 hex digest');
  return { name: url.searchParams.get('name') ?? url.hostname, host: url.hostname, port, token, fingerprint };
}

export function baseUrl(info: Pick<PairingInfo, 'host' | 'port'>): string {
  return `https://${info.host}:${info.port}`;
}
