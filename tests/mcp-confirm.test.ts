import type { ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { argsHash, confirmRequest, offersForms, readConfirm } from "../src/mcp/confirm.ts";

const withResponses = (inputResponses: unknown) => ({ mcpReq: { inputResponses } }) as unknown as ServerContext;
const withCapabilities = (capabilities: unknown) =>
  ({ mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": capabilities } } }) as unknown as ServerContext;

describe("a confirm form", () => {
  it("never asks for a secret", () => {
    expect(() => confirmRequest({ message: "Sign in", properties: { password: { type: "string", title: "Password" } }, required: [] })).toThrow();
    expect(() => confirmRequest({ message: "Who", properties: { contact: { type: "string", title: "Your email" } }, required: [] })).toThrow();
  });

  it("asks with a flat form of plain fields", () => {
    const request = confirmRequest({
      message: "Publish this recipe?",
      properties: { slug: { type: "string", title: "Address", default: "pad-thai" }, publish: { type: "boolean", title: "Publish", default: true } },
      required: ["slug", "publish"],
    }) as any;
    expect(JSON.stringify(request)).toContain('"requestedSchema":{"type":"object"');
  });

  it("binds the answer to the same arguments, in any key order", async () => {
    const one = await argsHash({ id: "r1", account_id: "a" }, []);
    expect(await argsHash({ account_id: "a", id: "r1" }, [])).toBe(one);
    expect(await argsHash({ id: "r1", account_id: "a", confirm: true }, [])).toBe(one);
    expect(await argsHash({ id: "r2", account_id: "a" }, [])).not.toBe(one);
    expect(await argsHash({ id: "r1", account_id: "a", slug: "x" }, ["slug"])).toBe(one);
  });

  it("reads accept, decline and cancel, and anything else as cancel", () => {
    expect(readConfirm(withResponses({ confirm: { action: "accept", content: { publish: true } } }))).toEqual({ kind: "accept", content: { publish: true } });
    expect(readConfirm(withResponses({ confirm: { action: "decline" } }))).toEqual({ kind: "decline" });
    expect(readConfirm(withResponses({ confirm: { action: "cancel" } }))).toEqual({ kind: "cancel" });
    expect(readConfirm(withResponses(undefined))).toEqual({ kind: "cancel" });
    expect(readConfirm(withResponses({ answer: { action: "accept", content: {} } }))).toEqual({ kind: "cancel" });
  });

  it("is sent only to a client that shows forms", () => {
    expect(offersForms(withCapabilities({ elicitation: {} }))).toBe(true);
    expect(offersForms(withCapabilities({ elicitation: { form: {} } }))).toBe(true);
    expect(offersForms(withCapabilities({ elicitation: { url: {} } }))).toBe(false);
    expect(offersForms(withCapabilities({}))).toBe(false);
  });
});
