import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import type { TLSSocket } from 'node:tls';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';

export interface CertMaterial {
  cert: string;
  key: string;
  /** Lowercase hex SHA-256 of the DER certificate, no separators. */
  fingerprint: string;
}

export function normalizeFingerprint(fp: string): string {
  return fp.replace(/^sha256:/i, '').replace(/:/g, '').toLowerCase();
}

export function certFingerprint(certPem: string): string {
  return normalizeFingerprint(new X509Certificate(certPem).fingerprint256);
}

/** Creates a self-signed EC P-256 certificate on first use; reuses it afterwards so the pinned fingerprint stays stable. */
export function ensureCert(certPath: string, keyPath: string, commonName: string): CertMaterial {
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
        '-keyout', keyPath, '-out', certPath, '-days', '3650', '-subj', `/CN=${commonName}`,
      ],
      { stdio: 'pipe' },
    );
    fs.chmodSync(keyPath, 0o600);
  }
  const cert = fs.readFileSync(certPath, 'utf8');
  const key = fs.readFileSync(keyPath, 'utf8');
  return { cert, key, fingerprint: certFingerprint(cert) };
}

/**
 * fetch that only talks to a server presenting the certificate with this exact
 * fingerprint. No CA is involved: the pin is the trust anchor, so the cert's
 * self-signed status and hostname are irrelevant, and a MITM fails the pin.
 */
export function pinnedFetch(expectedFingerprint: string, headers: Record<string, string> = {}): typeof fetch {
  const expected = normalizeFingerprint(expectedFingerprint);
  // No session resumption: a resumed TLS 1.3 session carries no peer certificate, so the pin couldn't be checked.
  const base = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0 });
  const dispatcher = new Agent({
    // Task streams can sit quiet for many minutes (long builds, deep thinking); never time them out.
    bodyTimeout: 0,
    headersTimeout: 0,
    connect(opts, callback) {
      base(opts, (err, socket) => {
        if (err || !socket) return callback(err ?? new Error('TLS connect failed'), null);
        const actual = normalizeFingerprint((socket as TLSSocket).getPeerCertificate().fingerprint256 ?? '');
        if (actual !== expected) {
          socket.destroy();
          return callback(new Error(`TLS fingerprint mismatch: expected ${expected.slice(0, 16)}…, got ${actual.slice(0, 16)}…`), null);
        }
        callback(null, socket);
      });
    },
  });
  const impl = (input: string | URL | Request, init?: RequestInit) => {
    const merged = new Headers(init?.headers);
    for (const [k, v] of Object.entries(headers)) if (!merged.has(k)) merged.set(k, v);
    return undiciFetch(input as Parameters<typeof undiciFetch>[0], {
      ...(init as Parameters<typeof undiciFetch>[1]),
      headers: merged as unknown as HeadersInit,
      dispatcher,
    } as Parameters<typeof undiciFetch>[1]);
  };
  return impl as unknown as typeof fetch;
}
