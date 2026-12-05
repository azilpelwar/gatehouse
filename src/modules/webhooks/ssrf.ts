import { lookup, Resolver as DnsResolver } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * SSRF guard for webhook URLs (SPEC:339–341, docs/API.md "Blocked addresses"). Used at registration and again before
 * every delivery attempt; the delivery then connects to the address vetted here, so a second DNS answer can't
 * redirect it (DNS rebinding).
 */

export type ResolvedAddress = { address: string; family: 4 | 6 };
/**
 * Resolves a hostname to every address it has. `allowed` is true for WEBHOOK_ALLOWED_HOSTS entries. Injectable so
 * tests can simulate DNS changes.
 */
export type Resolver = (hostname: string, allowed: boolean) => Promise<ResolvedAddress[]>;

const DNS_TIMEOUT_MS = 3_000;

// Public names go through c-ares (`dns.Resolver`), not getaddrinfo: c-ares does not use the libuv threadpool that
// scrypt needs (D-057), and its own timeout really cancels the query. 1 s × 2 tries per record type.
const cares = new DnsResolver({ timeout: 1_000, tries: 2 });

async function resolvePublic(hostname: string): Promise<ResolvedAddress[]> {
  const [v4, v6] = await Promise.allSettled([cares.resolve4(hostname), cares.resolve6(hostname)]);
  const out: ResolvedAddress[] = [];
  if (v4.status === 'fulfilled') out.push(...v4.value.map((address) => ({ address, family: 4 as const })));
  if (v6.status === 'fulfilled') out.push(...v6.value.map((address) => ({ address, family: 6 as const })));
  if (out.length === 0) throw new Error('host could not be resolved');
  return out;
}

/**
 * Allowed hosts are often container names known only to the system resolver (/etc/hosts, Docker DNS), so they use
 * getaddrinfo, with a timeout. Everyone else uses c-ares.
 */
export const defaultResolver: Resolver = async (hostname, allowed) => {
  if (!allowed) return resolvePublic(hostname);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('DNS lookup timed out')), DNS_TIMEOUT_MS);
  });
  try {
    const answers = await Promise.race([lookup(hostname, { all: true, verbatim: true }), timeout]);
    return answers.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
  } finally {
    clearTimeout(timer);
  }
};

// Two lists: one BlockList matches IPv4 addresses against IPv6 rules through their mapped form, so `::/8` would block
// every IPv4 address.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network", incl. 0.0.0.0
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT (also Alibaba metadata 100.100.100.200)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. broadcast
] as const) {
  blocked4.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 8], // unspecified, loopback, IPv4-compatible; IPv4-mapped is unwrapped and checked as IPv4 first
  ['64:ff9b::', 96], // NAT64: embeds an IPv4 address
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 32], // Teredo: embeds an IPv4 address
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4: embeds an IPv4 address
  ['fc00::', 7], // unique local (incl. AWS metadata fd00:ec2::254)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const) {
  blocked6.addSubnet(net, prefix, 'ipv6');
}

/** Names that are internal whatever they resolve to. */
const BLOCKED_NAMES = new Set(['localhost', 'metadata.google.internal', 'metadata']);

/** `::ffff:a.b.c.d` or `::ffff:XXXX:XXXX` → `a.b.c.d`; anything else unchanged. */
export function unwrapIpv4Mapped(address: string): string {
  const lower = address.toLowerCase();
  const dotted = /^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted) return dotted[1]!;
  const hex = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return address;
}

/** True if the address is loopback, private, link-local, metadata, reserved, or not an IP at all. */
export function isBlockedAddress(address: string): boolean {
  const unwrapped = unwrapIpv4Mapped(address.replace(/%.*$/, '')); // drop an IPv6 zone id
  const family = isIP(unwrapped);
  if (family === 4) return blocked4.check(unwrapped, 'ipv4');
  if (family === 6) return blocked6.check(unwrapped, 'ipv6');
  return true;
}

export type UrlCheck =
  { ok: true; url: URL; hostname: string; addresses: ResolvedAddress[] } | { ok: false; reason: string };

/** Parses the URL: http/https only, no userinfo, a host. Hostname is lowercased, IPv6 brackets removed. */
export function parseWebhookUrl(raw: string): { ok: true; url: URL; hostname: string } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'must be a valid absolute URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { ok: false, reason: 'scheme must be http or https' };
  if (url.username || url.password) return { ok: false, reason: 'must not contain credentials' };
  const hostname = url.hostname
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '');
  if (!hostname) return { ok: false, reason: 'must have a host' };
  return { ok: true, url, hostname };
}

/**
 * Full check. `allowedHosts` (WEBHOOK_ALLOWED_HOSTS, lowercased) skip the address check, matched exactly. Otherwise
 * the host is resolved and **every** address must be allowed. Returns the vetted addresses to connect to.
 * `forDelivery: false` (registration): an allowed host is accepted without resolving it, so a receiver that isn't up
 * yet can still be registered; `addresses` is then empty.
 */
export async function checkWebhookUrl(
  raw: string,
  allowedHosts: string[],
  resolve: Resolver,
  forDelivery: boolean,
): Promise<UrlCheck> {
  const parsed = parseWebhookUrl(raw);
  if (!parsed.ok) return parsed;
  const { url, hostname } = parsed;
  const allowed = allowedHosts.includes(hostname);
  if (allowed && !forDelivery) return { ok: true, url, hostname, addresses: [] };

  let addresses: ResolvedAddress[];
  const literal = isIP(hostname);
  if (literal) {
    addresses = [{ address: hostname, family: literal === 6 ? 6 : 4 }];
  } else {
    if (!allowed && (BLOCKED_NAMES.has(hostname) || hostname.endsWith('.localhost'))) {
      return { ok: false, reason: 'host is not allowed' };
    }
    try {
      addresses = await resolve(hostname, allowed);
    } catch {
      return { ok: false, reason: 'host could not be resolved' };
    }
    if (addresses.length === 0) return { ok: false, reason: 'host could not be resolved' };
  }
  if (!allowed && addresses.some((a) => isBlockedAddress(a.address))) {
    return { ok: false, reason: 'host resolves to a private, loopback, link-local or reserved address' };
  }
  return { ok: true, url, hostname, addresses };
}
