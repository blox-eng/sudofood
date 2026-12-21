import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { downMessage } from "../src/api/errors.ts";
import * as untrustedModule from "../src/mcp/untrusted.ts";
import { connect } from "./mcp-client.ts";

const fixture = inject("auth");

// " at <field>" is how the SDK names a field; a filter's error names a position in plain words.
const machineWords = /MCP error|Invalid input|expected| at (?!position \d+\.)/;

async function toolError(name: string, args: Record<string, unknown>): Promise<string> {
  const { client } = await connect(fixture.cookA);
  const result: any = await client.callTool({ name, arguments: args });
  expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
  const { code, message, retryable } = JSON.parse(result.content[0].text);
  expect(code, `${name} ${JSON.stringify(args)}`).toMatch(/^[A-Z_]+$/);
  expect(typeof retryable).toBe("boolean");
  return message;
}

// The SDK client puts "MCP error <code>: " before what the server sent, once.
async function resourceError(uri: string): Promise<string> {
  const { client } = await connect(fixture.cookA);
  const error: Error = await client.readResource({ uri }).then(
    () => expect.fail(`${uri} was served`),
    (thrown) => thrown,
  );
  return error.message.replace(/^MCP error -?\d+: /, "");
}

afterEach(() => vi.restoreAllMocks());

describe("MCP errors", () => {
  it("answers bad tool input in plain words", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["get_recipe", {}],
      ["get_recipe", { id: 5 }],
      ["get_recipe", { id: "porchetta", servings: 0 }],
      ["get_recipe", { id: "porchetta", servings: "many" }],
      ["get_recipe", { id: "porchetta", serves: 4 }],
      ["get_recipe", { id: "\ud800" }],
      ["get_recipe", { id: "porchetta", include: ["steps"] }],
      ["find_recipes", { filter: "secret:1" }],
      ["find_recipes", { filter: "total_minutes:1.5" }],
      ["find_recipes", { filter: "level:" }],
      ["find_recipes", { filter: "a)" }],
      ["find_recipes", { filter: "total_minutes:[1 40]" }],
      ["find_recipes", { filter: ["pasta"] }],
      ["find_recipes", { sort: "secret" }],
      ["find_recipes", { limit: 1000 }],
      ["find_recipes", { next: 5 }],
      ["get_recipe", { id: "carbonara", version: 0 }],
      ["look_up", { kind: "standards", filter: "colour:red" }],
      ["look_up", { kind: "standards", food: "pork" }],
      ["look_up", { kind: "conversions" }],
      ["look_up", { kind: "conversions", from: 2 }],
      ["look_up", { kind: "conversions", from: "x".repeat(201) }],
      ["look_up", { kind: "techniques", limit: 0 }],
      ["look_up", { kind: "techniques", sort: "cause" }],
    ];

    for (const [name, args] of cases) {
      const text = await toolError(name, args);
      expect(text, `${name} ${JSON.stringify(args)}`).not.toMatch(machineWords);
    }
  });

  it("answers bad input with INVALID_INPUT and a missing thing with NOT_FOUND", async () => {
    const { client } = await connect(fixture.cookA);
    const bad: any = await client.callTool({ name: "get_recipe", arguments: {} });
    expect(JSON.parse(bad.content[0].text)).toEqual({ code: "INVALID_INPUT", message: "id is required.", retryable: false });
    const none: any = await client.callTool({ name: "get_recipe", arguments: { id: "porchetto" } });
    expect(JSON.parse(none.content[0].text)).toMatchObject({ code: "NOT_FOUND", retryable: false });
  });

  it("says which input is missing, and reuses the API's messages", async () => {
    expect(await toolError("get_recipe", {})).toBe("id is required.");
    expect(await toolError("get_recipe", { id: "porchetta", servings: 0 })).toBe("Servings must be between 1 and 100.");
    expect(await toolError("get_recipe", { id: "porchetta", serves: 4 })).toMatch(/^Unknown input 'serves'\. get_recipe takes: id, servings/);
    expect(await toolError("find_recipes", { filter: "total_minutes:1.5" })).toBe("`total_minutes` takes a whole number, not `1.5`.");
    expect(await toolError("find_recipes", { filter: "level:" })).toBe("The filter `level:` is not valid Lucene: a value is missing at position 6.");
    expect(await toolError("get_recipe", { id: "a\udc00" })).toBe("id is not valid.");
    expect(await toolError("get_recipe", { id: "\ud800b", include: ["failure_modes"] })).toBe("id is not valid.");
  });

  it("takes a filter as the REST API does", async () => {
    const { client } = await connect(fixture.cookA);
    const filter = "total_minutes:[* TO 40] AND ingredients.tags:egg";
    // Other test files finish cooks of the carbonara meanwhile, and its cooked count moves between the
    // two reads. Compare them again until they come from one moment.
    await vi.waitFor(
      async () => {
        const result: any = await client.callTool({ name: "find_recipes", arguments: { filter } });
        // The same cook on both sides: another test file may save this cook a kitchen meanwhile, and a kitchen changes the answer.
        const rest = await (
          await exports.default.fetch(`http://api.localhost:8787/recipes?filter=${encodeURIComponent(filter)}`, {
            headers: { authorization: `Bearer ${fixture.cookA}` },
          })
        ).text();

        // Other test files publish cook-written recipes that match this filter: the tool moves their words into untrusted_text.
        expect(JSON.parse(result.content[0].text)).toEqual(JSON.parse(untrustedModule.untrusted("list_recipes", rest)));
      },
      { timeout: 15_000, interval: 250 },
    );
  });

  it("answers resource errors in plain words", async () => {
    for (const uri of ["sudofood://recipes/porchetto", "sudofood://recipes/smash-burger"]) {
      expect(await resourceError(uri), uri).not.toMatch(machineWords);
    }
    expect(await resourceError("sudofood://recipes/porchetto")).toBe("No recipe 'porchetto'. Did you mean 'porchetta'?");
  });

  it("tells the assistant sudo.food is not answering when a tool hits a server error", async () => {
    const { client } = await connect(fixture.cookA);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("the database broke", { status: 500 }));

    const result: any = await client.callTool({ name: "find_recipes", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({ code: "SERVICE_ERROR", message: downMessage, retryable: true });
  });

  it("answers an exception inside a tool as SERVICE_ERROR, a result an agent can read", async () => {
    const { client } = await connect(fixture.cookA);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(untrustedModule, "untrusted").mockImplementation(() => {
      throw new Error("secret detail");
    });
    const result: any = await client.callTool({ name: "find_recipes", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({ code: "SERVICE_ERROR", message: downMessage, retryable: true });
  });

  it("still says sudo.food is not answering on a 503 with a problem body", async () => {
    const { client } = await connect(fixture.cookA);
    const problem = { type: "https://sudo.food/problems/unavailable", title: "Unavailable", status: 503, detail: "The database is down." };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(problem, { status: 503 }));

    const result: any = await client.callTool({ name: "find_recipes", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(result.content[0].text)).toEqual({ code: "SERVICE_ERROR", message: downMessage, retryable: true });
  });

  it("passes a 501 on: list_exports says what is not built yet", async () => {
    const { client } = await connect(fixture.cookA);
    const result: any = await client.callTool({ name: "list_exports", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(result.content[0].text)).toEqual({
      code: "NOT_BUILT",
      message: "Data exports aren't ready yet. Every list of the API reads the same data meanwhile.",
      retryable: false,
    });
  });
});
