import { describe, expect, it } from "vitest";
import { signedUrl } from "../src/storage.ts";

// Workers Free gives a request 10 ms of CPU. The Workers test pool freezes its clock while code runs,
// so this measures in Node. Node sends every WebCrypto call through its thread pool, which workerd
// does not: here that alone is about 3.5 ms of the 200 calls 100 signatures make. 100 signatures under
// 10 ms in Node leave workerd at least that margin. Deriving the key for each address took 18 ms.
const env = {
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_S3_REGION: "local",
  SUPABASE_S3_ACCESS_KEY_ID: "test-key-id",
  SUPABASE_S3_SECRET_ACCESS_KEY: "test-secret",
} as Env;

const cpuMs = async (run: () => Promise<unknown>) => {
  const before = process.cpuUsage();
  await run();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
};

const hundred = (now: Date) => Promise.all(Array.from({ length: 100 }, (_, n) => signedUrl(env, "GET", `files/${n}`, 60, now)));

describe("signedUrl", () => {
  it("signs 100 addresses in under 10 ms of CPU, in Node", async () => {
    const now = new Date("2026-12-10T12:00:00Z");
    for (let n = 0; n < 3; n++) await hundred(now);
    const runs = [];
    for (let n = 0; n < 10; n++) runs.push(await cpuMs(() => hundred(now)));
    expect(Math.min(...runs)).toBeLessThan(10);
  });

  it("signs each day with that day's key, and the same request alike every time", async () => {
    const day = (at: string) => signedUrl(env, "GET", "files/a", 60, new Date(at));
    const first = await day("2026-12-10T23:59:59Z");
    const next = await day("2026-12-11T00:00:00Z");
    expect(await day("2026-12-10T23:59:59Z")).toEqual(first);
    expect(new URL(next.url).searchParams.get("X-Amz-Credential")).toBe("test-key-id/20261211/local/s3/aws4_request");
    expect(new URL(next.url).searchParams.get("X-Amz-Signature")).not.toBe(new URL(first.url).searchParams.get("X-Amz-Signature"));
    expect(await signedUrl({ ...env, SUPABASE_S3_SECRET_ACCESS_KEY: "another-secret" }, "GET", "files/a", 60, new Date("2026-12-10T23:59:59Z"))).not.toEqual(first);
  });
});
