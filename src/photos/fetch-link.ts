import { extensions, type PhotoType } from "./strip.ts";

// Fetches a photo from a link the cook gave, without letting the link reach anything private: each
// URL, the first and every redirect, must be http(s) without credentials, and its host a public
// address or a name whose every A and AAAA answer is public. Redirects are followed by hand so each
// hop is checked before it is fetched.

export type Resolve = (name: string) => Promise<string[]>;
export type FetchDeps = { fetch: typeof fetch; resolve: Resolve; maxBytes: number };
export type Fetched = { ok: true; bytes: Uint8Array; contentType: PhotoType } | { ok: false; reason: "not-fetchable" };

const notFetchable = { ok: false, reason: "not-fetchable" } as const;
const maxRedirects = 3;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export async function fetchImage(link: string, deps: FetchDeps): Promise<Fetched> {
  let next = link;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = await publicUrl(next, deps.resolve);
    if (!url) return notFetchable;
    let res: Response;
    try {
      res = await deps.fetch(url, { redirect: "manual" });
    } catch {
      return notFetchable;
    }
    if (!redirectStatuses.has(res.status)) return image(res, deps.maxBytes);
    await res.body?.cancel();
    const location = res.headers.get("location");
    if (!location) return notFetchable;
    next = URL.parse(location, url)?.href ?? "";
  }
  return notFetchable;
}

async function image(res: Response, maxBytes: number): Promise<Fetched> {
  const type = res.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase() ?? "";
  if (!res.ok || !Object.hasOwn(extensions, type) || Number(res.headers.get("content-length")) > maxBytes) {
    await res.body?.cancel();
    return notFetchable;
  }
  try {
    const bytes = await readCapped(res.body, maxBytes);
    return bytes ? { ok: true, bytes, contentType: type as PhotoType } : notFetchable;
  } catch {
    return notFetchable;
  }
}

// The body up to limit bytes; undefined past it, so a large body is never held whole.
export async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of body ?? []) {
    size += part.length;
    if (size > limit) return undefined;
    parts.push(part);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

async function publicUrl(link: string, resolve: Resolve): Promise<string | undefined> {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return undefined;
  const host = url.hostname.replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return undefined;
  const literal = host.startsWith("[") ? host.slice(1, -1) : ipv4(host) && host;
  if (literal) return isPublic(literal) ? url.href : undefined;
  try {
    const addresses = await resolve(host);
    return addresses.length > 0 && addresses.every(isPublic) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// [first address, prefix length] of every IPv4 block that is not the public internet.
const privateV4: [number, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
].map(([base, bits]) => [ipv4(base as string)!, bits as number]);

export function isPublic(address: string): boolean {
  const v4 = ipv4(address);
  if (v4 !== undefined) return !privateV4.some(([base, bits]) => v4 >>> (32 - bits) === base >>> (32 - bits));
  const v6 = ipv6(address);
  if (!v6) return false;
  const [first, second] = v6 as [number, number];
  // Global unicast only: 2000::/3, less documentation (2001:db8::/32), 6to4 (2002::/16) and the IETF
  // block with Teredo (2001::/23), which carry an IPv4 address inside. Mapped, local and multicast
  // addresses all fall outside 2000::/3.
  if ((first & 0xe000) !== 0x2000) return false;
  if (first === 0x2002 || (first === 0x2001 && (second === 0x0db8 || second < 0x0200))) return false;
  return true;
}

function ipv4(text: string): number | undefined {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return undefined;
  return parts.reduce((sum, part) => sum * 256 + Number(part), 0);
}

function ipv6(text: string): number[] | undefined {
  const at = text.lastIndexOf(":");
  const v4 = ipv4(text.slice(at + 1));
  if (v4 === undefined && text.includes(".")) return undefined;
  const hex = v4 === undefined ? text : `${text.slice(0, at + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  const halves = hex.split("::");
  if (halves.length > 2) return undefined;
  const groups = (half: string | undefined) => (half ? half.split(":") : []);
  const [left, right] = [groups(halves[0]), groups(halves[1])];
  if (![...left, ...right].every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return undefined;
  const values = (list: string[]) => list.map((group) => parseInt(group, 16));
  const known = left.length + right.length;
  if (halves.length === 1) return known === 8 ? values(left) : undefined;
  return known < 8 ? [...values(left), ...Array<number>(8 - known).fill(0), ...values(right)] : undefined;
}

const dohUrl = "https://cloudflare-dns.com/dns-query";
const lookupMs = 3_000;
const maxCnameDepth = 5;
const recordTypes = { A: 1, AAAA: 28 } as const;
const cname = 5;

type DnsAnswer = { Status: number; Answer?: { type: number; data: string }[] };

// The addresses a name resolves to, by DNS over HTTPS. A lookup that fails, times out or names
// no such domain throws, so the link is refused.
export function dohResolver(fetch: typeof globalThis.fetch): Resolve {
  return async (name) => (await Promise.all((["A", "AAAA"] as const).map((type) => lookup(fetch, name, type, 0)))).flat();
}

async function lookup(fetch: typeof globalThis.fetch, name: string, type: keyof typeof recordTypes, depth: number): Promise<string[]> {
  const res = await fetch(`${dohUrl}?${new URLSearchParams({ name, type })}`, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(lookupMs),
  });
  if (!res.ok) throw new Error(`DNS over HTTPS answered ${res.status} for ${name}`);
  const answer = (await res.json()) as DnsAnswer;
  if (answer.Status !== 0) throw new Error(`DNS answered status ${answer.Status} for ${name}`);
  const records = answer.Answer ?? [];
  const addresses = records.filter((record) => record.type === recordTypes[type]).map((record) => record.data);
  if (addresses.length > 0) return addresses;
  const alias = records.findLast((record) => record.type === cname)?.data.replace(/\.$/, "");
  if (!alias) return [];
  if (depth >= maxCnameDepth) throw new Error(`more than ${maxCnameDepth} CNAMEs from ${name}`);
  return lookup(fetch, alias, type, depth + 1);
}
