import os from 'node:os';

export interface LanInterface {
  name: string;
  address: string;
  netmask: string;
  /** e.g. 192.168.1.0/24 */
  cidr: string;
}

/** Tunnels, VPNs, AirDrop and bridges: never treated as "the LAN". */
const NON_LAN_PREFIXES = ['utun', 'tun', 'tap', 'ppp', 'ipsec', 'gif', 'stf', 'awdl', 'llw', 'bridge', 'anpi', 'ap'];

export function ipToInt(ip: string): number {
  const octets = ip.split('.').map(Number);
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

export function isPrivateIPv4(ip: string): boolean {
  const n = ipToInt(ip);
  return (
    (n & 0xff000000) >>> 0 === 0x0a000000 || // 10.0.0.0/8
    (n & 0xfff00000) >>> 0 === 0xac100000 || // 172.16.0.0/12
    (n & 0xffff0000) >>> 0 === 0xc0a80000 // 192.168.0.0/16
  );
}

export function inSubnet(ip: string, network: string, netmask: string): boolean {
  const mask = ipToInt(netmask);
  return ((ipToInt(ip) & mask) >>> 0) === ((ipToInt(network) & mask) >>> 0);
}

function maskBits(netmask: string): number {
  return ipToInt(netmask).toString(2).replace(/0/g, '').length;
}

/** Socket addresses arrive as `::ffff:192.168.1.5` on dual-stack sockets. */
export function normalizeRemote(address: string | undefined): string | undefined {
  if (!address) return undefined;
  return address.startsWith('::ffff:') ? address.slice(7) : address;
}

export function listLanInterfaces(): LanInterface[] {
  const result: LanInterface[] = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (NON_LAN_PREFIXES.some((p) => name.startsWith(p))) continue;
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal || !isPrivateIPv4(a.address)) continue;
      const network = (ipToInt(a.address) & ipToInt(a.netmask)) >>> 0;
      const net = [24, 16, 8, 0].map((s) => (network >>> s) & 255).join('.');
      result.push({ name, address: a.address, netmask: a.netmask, cidr: `${net}/${maskBits(a.netmask)}` });
    }
  }
  return result;
}

/** `preferred` may be an interface name (en0) or one of its addresses. Defaults to en0, then the first LAN interface. */
export function pickLanInterface(preferred?: string): LanInterface {
  const all = listLanInterfaces();
  if (preferred) {
    const match = all.find((i) => i.name === preferred || i.address === preferred);
    if (!match) {
      const known = all.map((i) => `${i.name} (${i.address})`).join(', ') || 'none';
      throw new Error(`No private IPv4 LAN interface matches "${preferred}". Available: ${known}`);
    }
    return match;
  }
  const chosen = all.find((i) => i.name === 'en0') ?? all[0];
  if (!chosen) {
    throw new Error('No private IPv4 LAN interface found. Are you connected to WiFi/Ethernet?');
  }
  return chosen;
}

/**
 * multicast-dns options that keep mDNS on one interface. `interface` alone would also become the
 * bind address, and a socket bound to a unicast IP never receives multicast on macOS, so queries
 * would go unanswered. Bind the wildcard and let `interface` pick group membership and outgoing
 * packets. Typed loosely: bonjour-service's typings don't list these pass-through options.
 */
export function mdnsOptions(iface: LanInterface): object {
  return { interface: iface.address, bind: '0.0.0.0' };
}

/** True when `remote` may talk to a server bound on `iface`: same subnet, or this machine itself. */
export function isAllowedPeer(remote: string | undefined, iface: LanInterface): boolean {
  const ip = normalizeRemote(remote);
  if (!ip || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  if (ip === iface.address || ip === '127.0.0.1') return true;
  return inSubnet(ip, iface.address, iface.netmask);
}
