import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalog } from "../src/domain/catalog.ts";
import { connect } from "./mcp-client.ts";

const machineWords = /MCP error|Invalid input|expected| at /;

async function toolError(name: string, args: Record<string, unknown>): Promise<string> {
  const { client } = await connect();
  const result: any = await client.callTool({ name, arguments: args });
  expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
  return result.content[0].text;
}

// The SDK client puts "MCP error <code>: " before what the server sent, once.
async function resourceError(uri: string): Promise<string> {
  const { client } = await connect();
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
      ["get_recipe", { id: "porchetta", serves: 0 }],
      ["get_recipe", { id: "porchetta", serves: "many" }],
      ["get_recipe", { id: "porchetta", servings: 4 }],
      ["find_recipes", { max_total: 0 }],
      ["find_recipes", { max_total: "soon" }],
      ["find_recipes", { ingredients: [1, 2] }],
      ["find_recipes", { ingredients: { pasta: true } }],
      ["find_recipes", { limit: 1000 }],
      ["find_recipes", { cursor: 5 }],
      ["get_standards", { food: 5 }],
      ["convert", {}],
      ["convert", { amount: "two", unit: "cups" }],
      ["convert", { unit: "x".repeat(41), amount: 1 }],
      ["debug_dinner", { id: "porchetta" }],
      ["debug_dinner", { id: "porchetta", symptom: "" }],
    ];

    for (const [name, args] of cases) {
      const text = await toolError(name, args);
      expect(text, `${name} ${JSON.stringify(args)}`).not.toMatch(machineWords);
    }
  });

  it("says which input is missing, and reuses the API's messages", async () => {
    expect(await toolError("get_recipe", {})).toBe("id is required.");
    expect(await toolError("find_recipes", { max_total: 0 })).toBe("max_total must be a whole number of minutes, 1 or more.");
    expect(await toolError("find_recipes", { ingredients: [1, 2] })).toBe(
      'ingredients is a list of words, like ["pasta", "eggs"].',
    );
  });

  it("takes ingredients as a list", async () => {
    const { client } = await connect();
    const result: any = await client.callTool({ name: "find_recipes", arguments: { ingredients: ["pasta", "eggs"] } });
    const rest = await (await exports.default.fetch("http://localhost/v1/recipes?ingredients=pasta,eggs")).json();

    expect(JSON.parse(result.content[0].text)).toEqual(rest);
  });

  it("answers resource errors in plain words", async () => {
    for (const uri of ["sudofood://recipes/porchetto", "sudofood://recipes/smash-burger"]) {
      expect(await resourceError(uri), uri).not.toMatch(machineWords);
    }
    expect(await resourceError("sudofood://recipes/porchetto")).toBe("No recipe 'porchetto'. Did you mean 'porchetta'?");
  });

  it("tells the assistant sudo.food is not answering when a tool hits a server error", async () => {
    vi.spyOn(catalog, "find").mockImplementation(() => {
      throw new Error("the catalog broke");
    });

    expect(await toolError("find_recipes", {})).toBe(
      "sudo.food is not answering. Try again in a few minutes; Cloudflare's status is at https://www.cloudflarestatus.com",
    );
  });
});
