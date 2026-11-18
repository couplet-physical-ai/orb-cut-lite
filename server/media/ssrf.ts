/**
 * The SSRF guard of URL imports (`media_import url`, server/media/import.ts): which URLs the server
 * may fetch on a caller's behalf, and which addresses it may connect to.
 *
 * - `checkImportUrl(raw)` (sync): https only, port 443 only, no credentials, at most 4000
 *   characters, and an IP-literal host must be public.
 * - `resolvePublic(host)`: `dns.lookup(host, {all: true})`; refused when ANY address is not public
 *   (one bad answer is enough: the connection could land on it). Returns the vetted address the
 *   fetch then connects to, and only to (server/media/import.ts pins it with a custom `lookup`, so a
 *   DNS rebind between this check and the connection cannot switch it).
 * - `blockedReason(ip)`: null for a public unicast address, else why not. Covers loopback, private
 *   (RFC 1918, ULA, deprecated site-local), link-local, CGNAT, "this network"/unspecified,
 *   multicast, reserved (240/4, IETF protocol assignments, discard, deprecated IPv4-compatible
 *   IPv6, everything outside 2000::/3), benchmarking, broadcast, documentation, cloud metadata
 *   (169.254.169.254, fd00:ec2::254, 100.100.100.200, 168.63.129.16), and IPv6 forms that carry an
 *   IPv4 address: IPv4-mapped (::ffff:a.b.c.d, also written ::ffff:7f00:1), IPv4-translated,
 *   NAT64 (64:ff9b::/96, local-use 64:ff9b:1::/48), 6to4 (2002::/16); Teredo (2001::/32) is
 *   refused outright.
 *
 * Dev/test only: `OCL_IMPORT_ALLOW_PRIVATE=1` lifts the address check (never the scheme, port,
 * credential or length checks) when dev identities are on (NODE_ENV development/test), so tests can
 * fetch a local https fixture. Production ignores it.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { CapabilityError } from "../../shared/capabilities/errors";
import { config } from "../config";

/** the longest import URL accepted */
export const MAX_IMPORT_URL_LENGTH = 4000;

// ---------------------------------------------------------------- address classification

/** a prefix rule: `bits` leading bits of `net` */
interface V4Rule {
  net: number;
  bits: number;
  reason: string;
}

const v4 = (cidr: string, reason: string): V4Rule => {
  const [ip, bits] = cidr.split("/");
  return { net: parseV4(ip)!, bits: Number(bits), reason };
};

/** most specific first: the first match wins */
const V4_RULES: V4Rule[] = [
  // cloud metadata services (inside the link-local / CGNAT / public ranges below)
  v4("169.254.169.254/32", "metadata"),
  v4("169.254.170.2/32", "metadata"), // ECS task metadata
  v4("100.100.100.200/32", "metadata"), // Alibaba
  v4("168.63.129.16/32", "metadata"), // Azure wire server
  v4("255.255.255.255/32", "broadcast"),
  v4("0.0.0.0/8", "unspecified"),
  v4("10.0.0.0/8", "private"),
  v4("100.64.0.0/10", "cgnat"),
  v4("127.0.0.0/8", "loopback"),
  v4("169.254.0.0/16", "link-local"),
  v4("172.16.0.0/12", "private"),
  v4("192.0.0.0/24", "reserved"), // IETF protocol assignments (incl. NAT64 discovery 192.0.0.170/171)
  v4("192.0.2.0/24", "documentation"),
  v4("192.31.196.0/24", "reserved"), // AS112-v4
  v4("192.52.193.0/24", "reserved"), // AMT
  v4("192.88.99.0/24", "reserved"), // 6to4 relay anycast (deprecated)
  v4("192.168.0.0/16", "private"),
  v4("192.175.48.0/24", "reserved"), // AS112 direct delegation
  v4("198.18.0.0/15", "benchmark"),
  v4("198.51.100.0/24", "documentation"),
  v4("203.0.113.0/24", "documentation"),
  v4("224.0.0.0/4", "multicast"),
  v4("240.0.0.0/4", "reserved"),
];

/** dotted-quad IPv4 -> unsigned 32-bit number (null unless exactly four decimal octets 0-255) */
function parseV4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const o = Number(p);
    if (o > 255) return null;
    n = n * 256 + o;
  }
  return n;
}

function inV4(n: number, rule: V4Rule): boolean {
  if (rule.bits === 0) return true;
  const shift = 32 - rule.bits;
  return Math.floor(n / 2 ** shift) === Math.floor(rule.net / 2 ** shift);
}

function v4Reason(n: number): string | null {
  for (const r of V4_RULES) if (inV4(n, r)) return r.reason;
  return null;
}

/** IPv6 text (no brackets, no zone) -> 16 bytes; null when not IPv6 */
function parseV6(ip: string): Uint8Array | null {
  if (isIP(ip) !== 6) return null;
  let text = ip;
  const out = new Uint8Array(16);
  // a trailing dotted quad (::ffff:1.2.3.4, ::1.2.3.4, 64:ff9b::10.0.0.1) -> two hex groups
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const n = parseV4(dotted[1]);
    if (n === null) return null;
    text = `${text.slice(0, dotted.index)}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  if (groups.length !== 8) return null;
  for (let i = 0; i < 8; i++) {
    const g = groups[i];
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const v = parseInt(g, 16);
    out[i * 2] = v >> 8;
    out[i * 2 + 1] = v & 0xff;
  }
  return out;
}

/** the first `bits` bits of `b` equal those of `prefix` */
function hasPrefix(b: Uint8Array, prefix: number[], bits: number): boolean {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if ((b[byte] & mask) !== ((prefix[byte] ?? 0) & mask)) return false;
  }
  return true;
}

const v4At = (b: Uint8Array, at: number): number => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
const allZero = (b: Uint8Array, from: number, to: number) => b.slice(from, to).every((x) => x === 0);

function v6Reason(b: Uint8Array): string | null {
  // ::/128, ::1/128, and the rest of ::/96 (deprecated IPv4-compatible addresses)
  if (allZero(b, 0, 12)) {
    if (allZero(b, 12, 16)) return "unspecified";
    if (allZero(b, 12, 15) && b[15] === 1) return "loopback";
    return v4Reason(v4At(b, 12)) ?? "reserved";
  }
  // ::ffff:0:0/96 IPv4-mapped: the IPv4 address it stands for decides
  if (allZero(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) return v4Reason(v4At(b, 12));
  // ::ffff:0:0:0/96 IPv4-translated (RFC 2765)
  if (allZero(b, 0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) return v4Reason(v4At(b, 12)) ?? "reserved";
  // fd00:ec2::254 (AWS IMDS over IPv6), before the ULA rule that contains it
  if (b[0] === 0xfd && b[1] === 0x00 && b[2] === 0x0e && b[3] === 0xc2 && allZero(b, 4, 14) && b[14] === 0x02 && b[15] === 0x54) return "metadata";
  // 64:ff9b::/96 NAT64 well-known prefix: the embedded IPv4 decides
  if (hasPrefix(b, [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], 96)) return v4Reason(v4At(b, 12));
  // 64:ff9b:1::/48 local-use NAT64 (RFC 8215): translation inside some local network; never public
  if (hasPrefix(b, [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], 48)) return v4Reason(v4At(b, 12)) ?? "reserved";
  // 2001::/32 Teredo (refused outright), the rest of 2001::/23 (IETF protocol assignments, benchmarking 2001:2::/48, ORCHID)
  if (hasPrefix(b, [0x20, 0x01, 0x00, 0x00], 32)) return "teredo";
  if (hasPrefix(b, [0x20, 0x01, 0x00, 0x00], 23)) return "reserved";
  // 2001:db8::/32 and 3fff::/20 documentation
  if (hasPrefix(b, [0x20, 0x01, 0x0d, 0xb8], 32)) return "documentation";
  if (hasPrefix(b, [0x3f, 0xff], 20)) return "documentation";
  // 2002::/16 6to4: the embedded IPv4 (bits 16-47) decides
  if (hasPrefix(b, [0x20, 0x02], 16)) return v4Reason(v4At(b, 2));
  // 100::/64 discard-only
  if (hasPrefix(b, [0x01, 0x00, 0, 0, 0, 0, 0, 0], 64)) return "reserved";
  // fc00::/7 unique local, fe80::/10 link-local, fec0::/10 site-local (deprecated), ff00::/8 multicast
  if (hasPrefix(b, [0xfc], 7)) return "ula";
  if (hasPrefix(b, [0xfe, 0x80], 10)) return "link-local";
  if (hasPrefix(b, [0xfe, 0xc0], 10)) return "private";
  if (hasPrefix(b, [0xff], 8)) return "multicast";
  // 5f00::/16 SRv6 SIDs; then anything outside global unicast 2000::/3 is not an internet host
  if (hasPrefix(b, [0x5f, 0x00], 16)) return "reserved";
  if (!hasPrefix(b, [0x20], 3)) return "reserved";
  return null;
}

/**
 * Why the server must not connect to `ip`, or null when it is a public unicast address.
 * Reasons: loopback, private, ula, link-local, cgnat, unspecified, multicast, broadcast, reserved,
 * benchmark, documentation, metadata, teredo, invalid (not an IP address at all).
 */
export function blockedReason(ip: string): string | null {
  let text = ip.trim();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  const kind = isIP(text);
  if (kind === 4) {
    const n = parseV4(text);
    return n === null ? "invalid" : v4Reason(n);
  }
  if (kind === 6) {
    const b = parseV6(text.toLowerCase());
    return b ? v6Reason(b) : "invalid";
  }
  return "invalid";
}

// ---------------------------------------------------------------- dev/test switch

/**
 * `OCL_IMPORT_ALLOW_PRIVATE=1` with dev identities on (NODE_ENV development/test): skip the
 * address check so a local fixture can be fetched. Read at call time; production ignores it.
 */
export function importAllowsPrivate(): boolean {
  if (!config.devAuth) return false;
  return ["1", "true", "yes"].includes((process.env.OCL_IMPORT_ALLOW_PRIVATE ?? "").trim().toLowerCase());
}

// ---------------------------------------------------------------- URL check

const notAllowed = (message: string, reason: string, hint?: string) => new CapabilityError("url_not_allowed", message, { details: { reason }, ...(hint ? { hint } : {}) });

/** the host of a URL without IPv6 brackets */
export function bareHost(u: URL): string {
  const h = u.hostname;
  return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
}

/**
 * An import URL the server may fetch, or CapabilityError("url_not_allowed"): https, port 443, no
 * user:password, at most 4000 characters, and an IP-literal host must be a public address
 * (a name is checked when it is resolved: `resolvePublic`).
 */
export function checkImportUrl(raw: string): URL {
  if (typeof raw !== "string" || !raw.trim()) throw notAllowed("Give the URL of the file to import.", "empty");
  const text = raw.trim();
  if (text.length > MAX_IMPORT_URL_LENGTH) throw notAllowed(`The URL is longer than ${MAX_IMPORT_URL_LENGTH} characters.`, "too_long");
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw notAllowed("That is not a valid URL.", "invalid");
  }
  if (u.protocol !== "https:") throw notAllowed(`Only https URLs can be imported (this one is ${u.protocol.replace(/:$/, "")}).`, "scheme");
  if (u.username || u.password) throw notAllowed("The URL may not carry a user name or password.", "credentials", "Use a URL that needs no sign-in (a public or pre-signed link), or download the file and upload it.");
  // the URL parser drops the default port: anything left is not 443
  if (u.port !== "") throw notAllowed(`Only the standard https port (443) is allowed (this URL uses ${u.port}).`, "port");
  const host = bareHost(u);
  if (!host) throw notAllowed("The URL has no host.", "invalid");
  if (isIP(host) && !importAllowsPrivate()) {
    const why = blockedReason(host);
    if (why) throw notAllowed("The URL points at an address that is not on the public internet.", why);
  }
  return u;
}

// ---------------------------------------------------------------- DNS

export type Lookup = (host: string) => Promise<{ address: string; family: 4 | 6 }[]>;

const systemLookup: Lookup = async (host) => {
  const all = await dnsLookup(host, { all: true, verbatim: true });
  return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

let lookupImpl: Lookup = systemLookup;

/** tests: answer DNS with `fn` (null: the system resolver again) */
export function setLookupForTests(fn: Lookup | null): void {
  lookupImpl = fn ?? systemLookup;
}

const DNS_TIMEOUT_MS = 10_000;

/**
 * Resolve `host` and vet EVERY address it has (one non-public answer refuses the host: the
 * connection could land on it). Returns the address to connect to (the first). An IP literal is
 * checked as is. Throws CapabilityError `url_not_allowed` (not public) or `fetch_failed` (no
 * answer).
 */
export async function resolvePublic(host: string): Promise<{ address: string; family: 4 | 6 }> {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const allowPrivate = importAllowsPrivate();
  const literal = isIP(bare);
  if (literal) {
    const why = allowPrivate ? null : blockedReason(bare);
    if (why) throw notAllowed("The URL points at an address that is not on the public internet.", why);
    return { address: bare, family: literal === 6 ? 6 : 4 };
  }
  let answers: { address: string; family: 4 | 6 }[];
  let timer: NodeJS.Timeout | undefined;
  try {
    answers = await Promise.race([
      lookupImpl(bare),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("DNS timed out"), { code: "ETIMEOUT" })), DNS_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    const missing = code === "ENOTFOUND" || code === "ENODATA" || code === "EAI_NONAME";
    throw new CapabilityError("fetch_failed", missing ? `${bare} could not be found (no DNS answer).` : `${bare} could not be resolved right now.`, {
      details: { reason: missing ? "dns_not_found" : "dns_error" },
      hint: "Check the host name in the URL.",
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!answers.length) throw new CapabilityError("fetch_failed", `${bare} could not be found (no DNS answer).`, { details: { reason: "dns_not_found" } });
  for (const a of answers) {
    if (!isIP(a.address)) throw notAllowed(`${bare} did not resolve to an IP address.`, "invalid");
    const why = allowPrivate ? null : blockedReason(a.address);
    // the address itself stays out of the message: no oracle for internal names
    if (why) throw notAllowed(`${bare} resolves to an address that is not on the public internet.`, why);
  }
  const first = answers[0];
  return { address: first.address, family: isIP(first.address) === 6 ? 6 : 4 };
}
