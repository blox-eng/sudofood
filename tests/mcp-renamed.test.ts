import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { renamedUntil } from "../src/mcp/renamed.ts";
import { answerOf, modernTool, noForms, workerFetch } from "./mcp-client.ts";

const fixture = inject("auth");
const cook = fixture.jobsCooks[1]!;
const owner = fixture.owner;

const rest = async (method: string, path: string, body?: unknown) => {
  const res = await workerFetch(`http://api.localhost:8787${path}`, {
    method,
    headers: { authorization: `Bearer ${cook}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(res.ok, `${method} ${path}: ${res.status}`).toBe(true);
  return res.status === 204 ? undefined : ((await res.json()) as any);
};

const toolError = (reply: any) => {
  expect(reply.result?.isError, JSON.stringify(reply)).toBe(true);
  expect(reply.result.content).toHaveLength(1);
  return answerOf(reply);
};

afterEach(() => {
  vi.restoreAllMocks();
});

// Surface: an agent's tools; authentication. A saved permission or an old chat calls a name that went
// away: until renamedUntil it says what replaced it, runs nothing, and an owner's name stays the owner's.
describe("an old tool name", () => {
  const cookId = crypto.randomUUID();

  beforeAll(async () => {
    await rest("PUT", `/cooks/${cookId}`, { recipe_id: "carbonara", servings: 2 });
  });

  afterAll(async () => {
    await rest("DELETE", `/cooks/${cookId}`);
  });

  it("update_cook_step says it is now record_step, and marks no step", async () => {
    const reply = await modernTool(cook, "update_cook_step", { id: cookId, n: 1, state: "done" }, {}, noForms);

    expect(toolError(reply)).toEqual({
      code: "INVALID_INPUT",
      message: "`update_cook_step` is now `record_step`. Call record_step with the same cook_id and n.",
      retryable: false,
    });
    const { items } = await rest("GET", `/cooks/${cookId}/steps?limit=1`);
    expect(items[0]).toMatchObject({ n: 1, state: "todo" });
  });

  it("list_standards says it is now look_up with kind: standards", async () => {
    const reply = await modernTool(cook, "list_standards", { filter: "kind:pork" }, {}, noForms);

    expect(toolError(reply).message).toBe("`list_standards` is now `look_up` with kind: standards.");
  });

  it("swap_ingredient says change_ingredient", async () => {
    const reply = await modernTool(cook, "swap_ingredient", { id: cookId, line: "guanciale", ingredient_id: "pork" }, {}, noForms);

    expect(toolError(reply).message).toBe("`swap_ingredient` is now `change_ingredient`.");
    expect(JSON.stringify(await rest("GET", `/cooks/${cookId}`))).not.toContain('"replacement"');
  });

  it("get_shopping_list and list_exports say they are not built yet", async () => {
    for (const [name, args] of [["get_shopping_list", { id: cookId }], ["list_exports", {}]] as const) {
      const reply = await modernTool(cook, name, args, {}, noForms);

      expect(toolError(reply), name).toEqual({
        code: "NOT_BUILT",
        message: "This is not built yet. It is on the REST API at https://api.sudo.food when it is.",
        retryable: false,
      });
    }
  });

  it("the old photo tools point to add_photo", async () => {
    for (const [name, words] of [
      ["get_photo_link", "`get_photo_link` is now `add_photo` with upload_link: true."],
      ["prepare_attachment_upload", "`prepare_attachment_upload` is now `add_photo`: send the photo by link or as data."],
      ["confirm_attachment_upload", "`confirm_attachment_upload` is now `add_photo`: send the photo by link or as data."],
    ]) {
      const reply = await modernTool(cook, name!, { id: cookId }, {}, noForms);

      expect(toolError(reply).message, name).toBe(words);
    }
  });

  it("an owner's old name says what replaced it to the owner", async () => {
    const reply = await modernTool(owner, "publish_draft", { kind: "recipe", id: "carbonara", version: 1, sha256: "0".repeat(64), slug: "carbonara" }, {}, noForms);

    expect(toolError(reply).message).toBe("`publish_draft` is now `decide_draft` with decision: publish.");
  });

  it("a cook's call of an owner's old name gets the owner-only words, as a cook's call of an owner job does", async () => {
    const ownerOnly = { code: "FORBIDDEN", message: "Only sudo.food's owner can do this.", retryable: false };

    for (const name of ["publish_draft", "decide_draft"]) {
      const reply = await modernTool(cook, name, { decision: "publish", id: "carbonara" }, {}, noForms);

      expect(toolError(reply), name).toEqual(ownerOnly);
    }
  });

  it("is an unknown tool from renamedUntil on", async () => {
    const unknown = await modernTool(cook, "no_such_tool", { id: cookId, n: 1, state: "done" }, {}, noForms);
    // The clock the end date reads, Date.now. The sign-in's check reads new Date(), so it stays real.
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(renamedUntil));

    const reply = await modernTool(cook, "update_cook_step", { id: cookId, n: 1, state: "done" }, {}, noForms);

    expect(JSON.stringify(reply)).toBe(JSON.stringify(unknown).replaceAll("no_such_tool", "update_cook_step"));
    expect(JSON.stringify(reply)).not.toContain("record_step");
  });
});
