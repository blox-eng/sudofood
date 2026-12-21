import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { experimental_readRawConfig } from "wrangler";
import { dohResolver, fetchImage, type Resolve } from "../src/photos/fetch-link.ts";
import { jpeg } from "./fixtures/images.ts";

const config = experimental_readRawConfig({ config: join(import.meta.dirname, "..", "wrangler.jsonc") }).rawConfig as { vars: { PHOTO_MAX_BYTES: string } };
const maxBytes = Number(config.vars.PHOTO_MAX_BYTES);

const publicAddress = "93.184.215.14";
const refused = { ok: false, reason: "not-fetchable" };

// A web that answers every request with a JPEG, unless a route says otherwise, and records each URL asked.
function web(routes: Record<string, () => Response> = {}) {
  const asked: string[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push(url);
    expect(init?.redirect).toBe("manual");
    return routes[url]?.() ?? new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
  }) as typeof globalThis.fetch;
  return { asked, fetch };
}

const everywherePublic: Resolve = async () => [publicAddress];

const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });

type Answer = { name: string; type: number; data: string };
// A DNS-over-HTTPS server: names → answers, by record type (1 A, 28 AAAA, 5 CNAME).
function doh(zone: Record<string, Answer[]>) {
  const asked: string[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin + url.pathname).toBe("https://cloudflare-dns.com/dns-query");
    expect(new Headers(init?.headers).get("accept")).toBe("application/dns-json");
    const name = url.searchParams.get("name")!;
    const type = url.searchParams.get("type") === "AAAA" ? 28 : 1;
    asked.push(`${name} ${type}`);
    const records = zone[name];
    if (!records) return Response.json({ Status: 3 });
    return Response.json({ Status: 0, Answer: records.filter((record) => record.type === type || record.type === 5) });
  }) as typeof globalThis.fetch;
  return { asked, fetch };
}

describe("refuses private, local and redirected links", () => {
  const literals = [
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost/",
    "http://127.1/",
    "http://2130706433/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://10.0.0.5/",
    "http://192.168.1.1/",
    "http://100.64.0.1/",
    "http://[fd00::1]/",
    "file:///etc/passwd",
    "ftp://x/",
    "http://user:pass@example.com/",
  ];

  it.each(literals)("%s", async (link) => {
    const { asked, fetch } = web();
    expect(await fetchImage(link, { fetch, resolve: everywherePublic, maxBytes })).toEqual(refused);
    expect(asked).toEqual([]);
  });

  it("a public link that redirects to the metadata address", async () => {
    const start = "https://photos.example.com/a.jpg";
    const { asked, fetch } = web({ [start]: redirect("http://169.254.169.254/") });
    expect(await fetchImage(start, { fetch, resolve: everywherePublic, maxBytes })).toEqual(refused);
    expect(asked).toEqual([start]);
  });

  it("a name whose A answer is private", async () => {
    const { asked, fetch } = web();
    const resolve: Resolve = async () => [publicAddress, "10.0.0.5"];
    expect(await fetchImage("https://inside.example.com/a.jpg", { fetch, resolve, maxBytes })).toEqual(refused);
    expect(asked).toEqual([]);
  });

  it("a name whose CNAME leads to a private name", async () => {
    const dns = doh({
      "photos.example.com": [{ name: "photos.example.com", type: 5, data: "inside.example.net." }],
      "inside.example.net": [{ name: "inside.example.net", type: 1, data: "10.0.0.5" }],
    });
    const { asked, fetch } = web();
    expect(await fetchImage("https://photos.example.com/a.jpg", { fetch, resolve: dohResolver(dns.fetch), maxBytes })).toEqual(refused);
    expect(dns.asked).toContain("inside.example.net 1");
    expect(asked).toEqual([]);
  });

  it("a CNAME chain deeper than 5", async () => {
    const zone: Record<string, Answer[]> = { "n6.example.com": [{ name: "n6.example.com", type: 1, data: publicAddress }] };
    for (let i = 0; i < 6; i++) zone[`n${i}.example.com`] = [{ name: `n${i}.example.com`, type: 5, data: `n${i + 1}.example.com.` }];
    const { asked, fetch } = web();
    expect(await fetchImage("https://n0.example.com/a.jpg", { fetch, resolve: dohResolver(doh(zone).fetch), maxBytes })).toEqual(refused);
    expect(asked).toEqual([]);
  });

  it("a name whose lookup fails", async () => {
    const { asked, fetch } = web();
    const failing: Resolve = async () => {
      throw new Error("lookup failed");
    };
    const serverError = (async () => new Response("", { status: 500 })) as unknown as typeof globalThis.fetch;
    for (const resolve of [failing, dohResolver(serverError), dohResolver(doh({}).fetch)]) {
      expect(await fetchImage("https://photos.example.com/a.jpg", { fetch, resolve, maxBytes })).toEqual(refused);
    }
    expect(asked).toEqual([]);
  });

  it("a name whose lookup never answers", async () => {
    const silent = ((_: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof globalThis.fetch;
    const { asked, fetch } = web();
    expect(await fetchImage("https://photos.example.com/a.jpg", { fetch, resolve: dohResolver(silent), maxBytes })).toEqual(refused);
    expect(asked).toEqual([]);
  });

  it("a chain of 4 redirects", async () => {
    const hops = [0, 1, 2, 3, 4].map((i) => `https://photos.example.com/${i}.jpg`);
    const { asked, fetch } = web(Object.fromEntries(hops.slice(0, 4).map((hop, i) => [hop, redirect(hops[i + 1]!)])));
    expect(await fetchImage(hops[0]!, { fetch, resolve: everywherePublic, maxBytes })).toEqual(refused);
    expect(asked).toEqual(hops.slice(0, 4));
  });
});

describe("refuses what is not a photo", () => {
  const link = "https://photos.example.com/a.jpg";

  it("a web page", async () => {
    const { fetch } = web({ [link]: () => new Response("<html></html>", { headers: { "content-type": "text/html" } }) });
    expect(await fetchImage(link, { fetch, resolve: everywherePublic, maxBytes })).toEqual(refused);
  });

  // Without a content-length, so only counting the bytes as they come can stop it.
  function streamOf(total: number) {
    const chunk = 65_536;
    let read = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const size = Math.min(chunk, total - read);
        if (size <= 0) return controller.close();
        read += size;
        controller.enqueue(new Uint8Array(size).fill(0xff));
      },
    });
    return { body, read: () => read, chunk };
  }

  it("a body one byte over the limit", async () => {
    const stream = streamOf(maxBytes + 1);
    const { fetch } = web({ [link]: () => new Response(stream.body, { headers: { "content-type": "image/jpeg" } }) });
    expect(await fetchImage(link, { fetch, resolve: everywherePublic, maxBytes })).toEqual(refused);
    expect(stream.read()).toBe(maxBytes + 1);
  });

  it("a body that never ends stops at the limit", async () => {
    const stream = streamOf(Number.MAX_SAFE_INTEGER);
    const { fetch } = web({ [link]: () => new Response(stream.body, { headers: { "content-type": "image/jpeg" } }) });
    expect(await fetchImage(link, { fetch, resolve: everywherePublic, maxBytes })).toEqual(refused);
    // The chunk that crosses the limit, and the one the stream keeps queued ahead of its reader.
    expect(stream.read()).toBeLessThanOrEqual(maxBytes + 2 * stream.chunk);
  });

  it("a declared length over the limit is not read", async () => {
    const stream = streamOf(maxBytes + 1);
    const { fetch } = web({
      [link]: () => new Response(stream.body, { headers: { "content-type": "image/jpeg", "content-length": String(maxBytes + 1) } }),
    });
    expect(await fetchImage(link, { fetch, resolve: everywherePublic, maxBytes })).toEqual(refused);
    expect(stream.read()).toBeLessThanOrEqual(stream.chunk);
  });

  it("keeps a JPEG, through public redirects and a public CNAME", async () => {
    const dns = doh({
      "photos.example.com": [
        { name: "photos.example.com", type: 5, data: "cdn.example.net." },
        { name: "cdn.example.net", type: 1, data: publicAddress },
      ],
      "cdn.example.net": [{ name: "cdn.example.net", type: 1, data: publicAddress }],
    });
    const hops = [0, 1, 2, 3].map((i) => `https://photos.example.com/${i}.jpg`);
    const { asked, fetch } = web(Object.fromEntries(hops.slice(0, 3).map((hop, i) => [hop, redirect(hops[i + 1]!)])));
    expect(await fetchImage(hops[0]!, { fetch, resolve: dohResolver(dns.fetch), maxBytes })).toEqual({ ok: true, bytes: jpeg, contentType: "image/jpeg" });
    expect(asked).toEqual(hops);
  });
});
