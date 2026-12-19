import { BlockList, isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";

/**
 * SSRF guard for outbound webhook URLs.
 *
 * An admin-supplied URL is a request the server makes on their behalf, so it
 * must never reach the app's own network: loopback, RFC 1918, link-local
 * (incl. the 169.254.169.254 cloud metadata endpoint), CGNAT, multicast or any
 * other reserved range, over IPv4 or IPv6.
 *
 * Two layers:
 *   1. `checkWebhookUrl` — syntax: https only, port 443, no credentials, a
 *      public-looking host name or a public IP literal. Run on save.
 *   2. `resolvePublicAddresses` — DNS: every address the host resolves to
 *      must be public. Run on save AND at connect time for every delivery
 *      (see webhook-http.ts), so a host that later re-points at a private
 *      address (DNS rebinding) is refused when it matters.
 */

export const MAX_WEBHOOK_URL_LENGTH = 2048;

const BLOCKED_HOST_SUFFIXES = [
  "localhost",
  "local",
  "localdomain",
  "internal",
  "intranet",
  "lan",
  "home",
  "home.arpa",
  "corp",
  "private",
  "test",
  "invalid",
  "example",
  "onion",
];

const blockedV4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
] as const) {
  blockedV4.addSubnet(net, prefix, "ipv4");
}

const blockedV6 = new BlockList();
for (const [net, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["::", 96], // IPv4-compatible (deprecated)
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments (Teredo, ORCHID, ...)
  ["2001:db8::", 32], // documentation
  ["3fff::", 20], // documentation (RFC 9637)
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const) {
  blockedV6.addSubnet(net, prefix, "ipv6");
}

/** Expands an IPv6 address to 8 numeric groups, or null if it isn't one. */
function ipv6Groups(address: string): number[] | null {
  let addr = address.toLowerCase();
  const zone = addr.indexOf("%");
  if (zone !== -1) addr = addr.slice(0, zone);
  if (isIP(addr) !== 6) return null;

  // Trailing dotted IPv4 (e.g. ::ffff:127.0.0.1) → two hex groups.
  const dotted = addr.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const o = dotted[2].split(".").map(Number);
    addr = `${dotted[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }

  const [head, tail] = addr.includes("::") ? addr.split("::") : [addr, null];
  const headParts = head ? head.split(":").filter((p) => p !== "") : [];
  const tailParts = tail ? tail.split(":").filter((p) => p !== "") : [];
  const fill = tail === null ? 0 : 8 - headParts.length - tailParts.length;
  const groups = [...headParts, ...Array(fill).fill("0"), ...tailParts].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

function v4FromGroups(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/** True when `address` is a public unicast IP that a webhook may reach. */
export function isPublicIp(address: string): boolean {
  const family = isIP(address.split("%")[0]);
  if (family === 4) return !blockedV4.check(address, "ipv4");
  if (family !== 6) return false;

  const groups = ipv6Groups(address);
  if (!groups) return false;

  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the
  // embedded IPv4 address, which is what the packet really reaches.
  const isMapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  const isNat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
  // Local-use NAT64 (64:ff9b:1::/48, RFC 8215) and SIIT (::ffff:0:a.b.c.d)
  // translate to IPv4 too; judge the embedded address the same way.
  const isLocalNat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1;
  const isSiit = groups.slice(0, 4).every((g) => g === 0) && groups[4] === 0xffff && groups[5] === 0;
  if (isMapped || isNat64 || isLocalNat64 || isSiit) {
    return isPublicIp(v4FromGroups(groups[6], groups[7]));
  }
  // 6to4 (2002:a.b.c.d::/48) embeds the IPv4 address in groups 1–2.
  if (groups[0] === 0x2002) {
    return isPublicIp(v4FromGroups(groups[1], groups[2]));
  }

  // Only global unicast (2000::/3) is ever public; everything else (SRv6
  // 5f00::/16, future allocations, ...) is refused rather than enumerated.
  if (groups[0] < 0x2000 || groups[0] > 0x3fff) return false;

  const canonical = groups.map((g) => g.toString(16)).join(":");
  return !blockedV6.check(canonical, "ipv6");
}

export type UrlCheck = { ok: true; url: URL } | { ok: false; error: string };

/** Syntax-level check of a webhook URL (no network access). */
export function checkWebhookUrl(raw: string): UrlCheck {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "Enter a URL." };
  if (trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    return { ok: false, error: "That URL is too long." };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: "That isn't a valid URL." };
  }
  if (url.protocol !== "https:") {
    return { ok: false, error: "The URL must start with https://." };
  }
  if (url.username || url.password) {
    return { ok: false, error: "Remove the user name and password from the URL." };
  }
  if (url.port && url.port !== "443") {
    return { ok: false, error: "The URL must use the standard https port (443)." };
  }

  // URL keeps IPv6 literals in brackets.
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return { ok: false, error: "The URL has no host name." };

  if (isIP(host)) {
    return isPublicIp(host)
      ? { ok: true, url }
      : { ok: false, error: "The URL points at a private or reserved address." };
  }

  const bare = host.replace(/\.$/, "");
  if (!bare.includes(".")) {
    return { ok: false, error: "Use a public host name, such as hooks.example.com." };
  }
  if (BLOCKED_HOST_SUFFIXES.some((s) => bare === s || bare.endsWith(`.${s}`))) {
    return { ok: false, error: "Use a public host name, not a local or internal one." };
  }
  return { ok: true, url };
}

export type ResolvedAddress = { address: string; family: number };
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const systemResolver: Resolver = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

export const UNUSABLE_HOST =
  "This host can't be reached as a public address. Use a public https URL.";

export class BlockedAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedAddressError";
  }
}

/**
 * Resolves `hostname` and returns its addresses, or throws
 * BlockedAddressError when it resolves to nothing or to ANY non-public
 * address (refusing outright, rather than picking a public one, so a
 * mixed answer can't be used to probe).
 */
export async function resolvePublicAddresses(
  hostname: string,
  resolver: Resolver = systemResolver,
): Promise<ResolvedAddress[]> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (!isPublicIp(host)) throw new BlockedAddressError(UNUSABLE_HOST);
    return [{ address: host, family: isIP(host) }];
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = await resolver(host);
  } catch {
    throw new BlockedAddressError(UNUSABLE_HOST);
  }
  // One message for "doesn't resolve" and "resolves privately", so the
  // check can't be used to map which internal host names exist.
  if (addresses.length === 0 || addresses.some((a) => !isPublicIp(a.address))) {
    throw new BlockedAddressError(UNUSABLE_HOST);
  }
  return addresses;
}
