import { env, exports } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { decodeJwt } from "jose";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";
import { modernTool } from "./mcp-client.ts";

// A confirm form answered after its 10 minutes says so; a changed or foreign state is still refused.
const fixture = inject("auth");
const [author, stranger] = fixture.formExpiryCooks as [string, string];
const authorId = decodeJwt(author).sub!;
const service = { apikey: env.SUPABASE_SECRET_KEY, authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` };
const run = Math.random().toString(16).slice(2, 8);
const expiredWords = "This confirm form expired. Call the tool again to be asked again.";
const bareRefusal = "Invalid or expired requestState";
const accepted = (slug: string) => ({ confirm: { action: "accept", content: { slug, confirm: true } } });

afterEach(() => vi.restoreAllMocks());

async function serviceCall(path: string, init: RequestInit = {}) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { ...service, "content-type": "application/json", prefer: "return=representation" },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  return res.json();
}

// Carbonara's body under a new title, a draft that would publish.
async function draftBody(): Promise<Record<string, unknown>> {
  const res = await exports.default.fetch(new Request("http://api.localhost:8787/recipes/carbonara/versions/1"));
  return { ...((await res.json()) as { body: Record<string, unknown> }).body, title: `Selfpub expiry ${run}` };
}

// The author's unpublished recipe, under a selfpub- id the setup's teardown removes, and the state of the form that asks to publish it.
async function asked(): Promise<{ id: string; requestState: string }> {
  const id = `selfpub-expiry-${run}-${Math.random().toString(16).slice(2, 8)}`;
  await serviceCall("/recipes", { method: "POST", body: JSON.stringify({ id, title: `Selfpub expiry ${run}`, author_id: authorId }) });
  await serviceCall("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: id, version: 1, body: await draftBody() }) });
  const reply = await modernTool(author, "publish_recipe", { id });
  expect(reply.result?.resultType, JSON.stringify(reply)).toBe("input_required");
  return { id, requestState: reply.result.requestState };
}

const statusOf = async (id: string) => ((await serviceCall(`/recipes?select=status&id=eq.${id}`)) as { status: string }[])[0]!.status;

// Past the state's 10 minutes on the clock the state reads, Date.now. The sign-in's check reads new Date(), so it stays real.
async function afterTenMinutes<T>(call: () => Promise<T>): Promise<T> {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 660_000);
  try {
    return await call();
  } finally {
    clock.mockRestore();
  }
}

const tamper = (state: string) => `${state.slice(0, 10)}${state[10] === "A" ? "B" : "A"}${state.slice(11)}`;

type Row = { user_id: string; tool: string; outcome: string; code: string | null };
async function refusedRows(): Promise<Row[]> {
  const filter = encodeURIComponent("tool:publish_recipe AND outcome:refused");
  const res = await worker.fetch(
    new Request(`http://api.localhost:8787/admin/activity?limit=100&filter=${filter}`, { headers: { authorization: `Bearer ${fixture.owner}` } }),
    env,
    createExecutionContext(),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { items: Row[] }).items.filter((row) => row.user_id === authorId);
}

describe("an expired confirm form", () => {
  it("an answer after 10 minutes gets clear words, publishes nothing and writes one refused row", async () => {
    const { id, requestState } = await asked();
    const before = (await refusedRows()).length;

    const answer = await afterTenMinutes(() => modernTool(author, "publish_recipe", { id }, { requestState, inputResponses: accepted(id) }));

    expect(answer.result?.isError, JSON.stringify(answer)).toBe(true);
    const { message } = JSON.parse(answer.result.content[0].text);
    expect(message).toBe(expiredWords);
    expect(message).not.toContain("requestState");
    expect(await statusOf(id)).toBe("draft");
    await vi.waitFor(async () => {
      const rows = await refusedRows();
      expect(rows).toHaveLength(before + 1);
      expect(rows[0]).toMatchObject({ tool: "publish_recipe", outcome: "refused", code: "-32602" });
    });
  });
});

describe("a hostile confirm form answer", () => {
  it("a tampered state is refused and publishes nothing", async () => {
    const { id, requestState } = await asked();

    const answer = await modernTool(author, "publish_recipe", { id }, { requestState: tamper(requestState), inputResponses: accepted(id) });

    expect(answer.error, JSON.stringify(answer)).toMatchObject({ code: -32602, message: bareRefusal });
    expect(await statusOf(id)).toBe("draft");
  });

  it("a state minted for another account is refused and publishes nothing", async () => {
    const { id, requestState } = await asked();

    const answer = await modernTool(stranger, "publish_recipe", { id }, { requestState, inputResponses: accepted(id) });

    expect(answer.error, JSON.stringify(answer)).toMatchObject({ code: -32602, message: bareRefusal });
    expect(await statusOf(id)).toBe("draft");
  });

  it("a tampered state past its 10 minutes gets the bare refusal, not the expiry words", async () => {
    const { id, requestState } = await asked();

    const answer = await afterTenMinutes(() => modernTool(author, "publish_recipe", { id }, { requestState: tamper(requestState), inputResponses: accepted(id) }));

    expect(answer.error, JSON.stringify(answer)).toMatchObject({ code: -32602, message: bareRefusal });
    expect(JSON.stringify(answer)).not.toContain(expiredWords);
    expect(await statusOf(id)).toBe("draft");
  });
});
