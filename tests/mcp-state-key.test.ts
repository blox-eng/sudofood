import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import * as keys from "../src/mcp/keys.ts";
import { stateCodec } from "../src/mcp/server.ts";

afterEach(() => vi.restoreAllMocks());

it("derives the state key again after a failed derivation", async () => {
  const fresh = { ...env, AUTH_SECRET: `state-key-${crypto.randomUUID()}` };
  vi.spyOn(keys, "deriveKey").mockRejectedValueOnce(new Error("derivation failed"));

  await expect(stateCodec(fresh)).rejects.toThrow("derivation failed");
  await expect(stateCodec(fresh)).resolves.toBeDefined();
});
