import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("answers GET /health with ok", async () => {
  const res = await exports.default.fetch("http://localhost/health");

  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});
