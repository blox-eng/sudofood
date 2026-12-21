import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, inject, it } from "vitest";
import worker from "../src/index.ts";
import { createServer } from "../src/mcp/server.ts";
import { jpeg } from "./fixtures/images.ts";

const fixture = inject("auth");
const words = "Photos aren't switched on yet. Everything else works.";
const id = "0b3c1f8e-5d6a-4c2b-9e7f-1a2b3c4d5e6f";

// Production goes live before photos: with no Storage S3 key yet, or with the region's go-live placeholder.
const settings: [string, Partial<Env>][] = [
  ["no Storage S3 key", { SUPABASE_S3_ACCESS_KEY_ID: undefined, SUPABASE_S3_SECRET_ACCESS_KEY: undefined }],
  ["only the S3 key id", { SUPABASE_S3_SECRET_ACCESS_KEY: undefined }],
  ["the region's go-live placeholder", { SUPABASE_S3_REGION: "GO-LIVE: the Supabase project's region, such as eu-central-1" }],
];

describe.each(settings)("with %s", (_, overrides) => {
  const photosOff = { ...env, ...overrides } as Env;
  const call = (method: string, path: string, body?: unknown) =>
    worker.fetch(
      new Request(new URL(path, "http://localhost:8787"), {
        method,
        redirect: "manual",
        headers: { authorization: `Bearer ${fixture.cookI}`, ...(body !== undefined && { "content-type": "application/json" }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
      photosOff,
      createExecutionContext(),
    );

  it.each([
    ["POST", "http://api.localhost:8787/attachments", { content_type: "image/jpeg", bytes: 1000 }],
    ["PATCH", `http://api.localhost:8787/attachments/${id}`, { status: "uploaded" }],
    ["DELETE", `http://api.localhost:8787/attachments/${id}`, undefined],
    ["GET", `http://api.localhost:8787/attachments/${id}/content`, undefined],
    ["GET", `http://api.localhost:8787/cooks/${id}/photo-link`, undefined],
  ])("answers %s %s with 503 photos-not-ready", async (method, path, body) => {
    const res = await call(method, path, body);
    expect(res.status).toBe(503);
    const problem = (await res.json()) as { type: string; detail: string };
    expect(problem.type).toBe("https://sudo.food/problems/photos-not-ready");
    expect(problem.detail).toBe(words);
  });

  it("shows the words on the photo link page", async () => {
    for (const method of ["GET", "POST"]) {
      const res = await call(method, `/photos/add/${id}.1999999999.${"a".repeat(43)}`);
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("Photos aren&#39;t switched on yet. Everything else works.");
    }
  });

  it("serves everything else, and a recipe's photos as ids with no download address", async () => {
    expect((await call("GET", "http://api.localhost:8787/recipes")).status).toBe(200);
    const res = await call("GET", "http://api.localhost:8787/recipes/porchetta?expand=attachments");
    expect(res.status).toBe(200);
    const recipe = (await res.json()) as { attachment_ids: string[]; attachments: { id: string; download_url: string | null }[] };
    expect(recipe.attachments.length).toBeGreaterThan(0);
    expect(recipe.attachments.map((file) => file.id)).toEqual(recipe.attachment_ids);
    for (const file of recipe.attachments) expect(file.download_url).toBeNull();
  });

  it("passes the words on through MCP", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(photosOff, { era: "legacy" }).connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    for (const [name, args] of [
      ["add_photo", { cook_id: id, photos: [{ data: btoa(String.fromCharCode(...jpeg)), content_type: "image/jpeg" }], place: ["cook"] }],
      ["get_attachment_content", { id }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).toBe(true);
      expect(result.content, name).toEqual([{ type: "text", text: JSON.stringify({ code: "PHOTOS_OFF", message: words, retryable: false }) }]);
    }
    await client.close();
  });
});
