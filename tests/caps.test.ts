import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { problem } from "./problem.ts";

// Runs alone (the "serial" project in vitest.config.ts): it lowers a cap that every cook shares.
const fixture = inject("auth");
const breather = "sudo.food is taking a breather. Try again tomorrow.";

async function setLimit(key: string, value: number) {
  const res = await fetch(fixture.settingUrl, { method: "POST", body: JSON.stringify({ key, value }) });
  expect(res.status).toBe(204);
}

afterEach(() => vi.restoreAllMocks());

describe("the cap on public writes for everyone, end to end", () => {
  it("is answered by PostgREST with 503 and the breather words, which the API passes on with a log line", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = JSON.stringify({ recipe_id: "carbonara", rating: 4 });
    const asCook = { authorization: `Bearer ${fixture.cookA}`, "content-type": "application/json" };
    await setLimit("limit_public_writes_per_day", 0);
    try {
      const direct = await fetch(`${env.SUPABASE_URL}/rest/v1/cook_logs`, { method: "POST", headers: { apikey: fixture.publishableKey, ...asCook }, body });
      expect(direct.status).toBe(503);
      expect(((await direct.json()) as { message: string }).message).toBe(breather);

      const res = await exports.default.fetch(new Request("http://localhost/v1/logs", { method: "POST", headers: asCook, body }));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual(problem(503, "daily-limit", breather));
      expect(logged.mock.calls.flat().join(" ")).toContain("daily cap");
    } finally {
      await setLimit("limit_public_writes_per_day", fixture.limits.limit_public_writes_per_day!);
    }
  });
});
