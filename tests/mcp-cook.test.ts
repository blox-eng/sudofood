import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ElicitRequest, ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, inject, it } from "vitest";
import { connect } from "./mcp-client.ts";

const fixture = inject("auth");
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

type Elicit = (request: ElicitRequest) => ElicitResult | Promise<ElicitResult>;

async function open(token: string | Record<string, string>, elicit?: Elicit) {
  const { client } = await connect({ ...(typeof token === "string" ? { token } : { headers: token }), elicit });
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<any> {
  const result = (await client.callTool({ name, arguments: args })) as any;
  expect(result.isError, result.content[0].text).toBeFalsy();
  return JSON.parse(result.content[0].text);
}

async function refused(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = (await client.callTool({ name, arguments: args })) as any;
  expect(result.isError).toBe(true);
  return result.content[0].text;
}

// Carbonara at its checkpoint step (7), ready for cook_next to ask.
async function atCheckpoint(client: Client): Promise<string> {
  const { code } = await call(client, "cook", { recipe: "carbonara", serves: 2 });
  for (let step = 2; step <= 7; step++) expect((await call(client, "cook_next", { code })).step_number).toBe(step);
  return code;
}

describe("cook_next at a checkpoint", () => {
  it("asks a client that declares elicitation, and its partly returns the fix", async () => {
    const asked: ElicitRequest[] = [];
    let reply = "partly";
    const client = await open(fixture.cookA, (request) => {
      asked.push(request);
      return { action: "accept", content: { answer: reply } };
    });
    const code = await atCheckpoint(client);
    expect(asked).toHaveLength(0);

    const fixed = await call(client, "cook_next", { code });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.params).toMatchObject({
      message: "Is the sauce silky and coating the pasta?",
      requestedSchema: { properties: { answer: { type: "string", enum: ["yes", "partly", "no"] } }, required: ["answer"] },
    });
    expect(fixed).toMatchObject({ step_number: 7, message: "Add another splash of hot pasta water and keep tossing, off the heat." });

    reply = "yes";
    expect(await call(client, "cook_next", { code })).toMatchObject({ step_number: 8, question: null });
  });

  it("leaves the question in the result when the cook declines the elicitation", async () => {
    const client = await open(fixture.cookA, () => ({ action: "decline" }));
    const code = await atCheckpoint(client);

    const result = await call(client, "cook_next", { code });
    expect(result).toMatchObject({ step_number: 7, question: { text: "Is the sauce silky and coating the pasta?" } });
    expect(await call(client, "cook_answer", { code, answer: "yes" })).toMatchObject({ step_number: 8 });
  });

  it("gives a client without elicitation the question as text, and cook_answer continues", async () => {
    const client = await open(fixture.cookA);
    const code = await atCheckpoint(client);

    const asked = await call(client, "cook_next", { code });
    expect(asked.message).toBe("Is the sauce silky and coating the pasta? Answer yes, partly or no with cook_answer.");
    expect(asked.question).toEqual({ text: "Is the sauce silky and coating the pasta?", answers: ["yes", "partly", "no"] });

    expect((await call(client, "cook_answer", { code, answer: "no" })).message).toBe(
      "Add another splash of hot pasta water and keep tossing, off the heat. Still stuck? Ask debug_dinner.",
    );
    expect(await call(client, "cook_answer", { code, answer: "yes" })).toMatchObject({ step_number: 8, question: null });
  });
});

describe("a porchetta that waits", () => {
  it("waits at the dry-salt step and resumes from a new MCP session by its suffix", async () => {
    const first = await open(fixture.cookA);
    const { code } = await call(first, "cook", { recipe: "porchetta", serves: 4 });
    await call(first, "cook_next", { code });
    await call(first, "cook_next", { code });
    const waiting = await call(first, "cook_next", { code });
    expect(waiting).toMatchObject({ state: "waiting", step_number: 3 });
    expect(waiting.message).toMatch(/^Waiting: dry-salt the skin until .+ UTC\. Say 'continue porchetta-[a-z2-7]{6}' when it's done\.$/);
    expect((await call(first, "cook_next", { code })).message).toBe(waiting.message);
    await first.close();

    const later = await open(fixture.cookA);
    expect((await call(later, "my_cooks", {})).items.map((item: any) => item.code)).toContain(code);
    const resumed = await call(later, "cook_next", { code: code.slice(-6), confirm_wait: true });
    expect(resumed).toMatchObject({ code, state: "cooking", step_number: 3 });
    expect(resumed.step.label).toBe("Dry-salt the skin");
  });
});

describe("another cook over MCP", () => {
  it("gets 'No cook with code …' for A's code on every cook tool", async () => {
    const a = await open(fixture.cookA);
    const { code } = await call(a, "cook", { recipe: "salmon", serves: 2 });
    const b = await open(fixture.cookB);
    const message = `No cook with code '${code}'. See your open cooks with my_cooks.`;

    expect(await refused(b, "cook_status", { code })).toBe(message);
    expect(await refused(b, "cook_next", { code, confirm_wait: true })).toBe(message);
    expect(await refused(b, "cook_answer", { code, answer: "yes" })).toBe(message);
    expect((await call(b, "my_cooks", {})).items.map((item: any) => item.code)).not.toContain(code);
  });

  it("gets the plain not-found message for a crafted code", async () => {
    const client = await open(fixture.cookA);
    for (const code of ["x' or '1'='1", "../../cook_sessions", "a".repeat(10_000), "pörchetta-7f3k2q"]) {
      const shown = code.length > 60 ? `${code.slice(0, 60)}…` : code;
      expect(await refused(client, "cook_status", { code })).toBe(`No cook with code '${shown}'. See your open cooks with my_cooks.`);
    }
  });
});

describe("an expired cook over MCP", () => {
  it("answers with its message", async () => {
    const client = await open(fixture.cookA);
    const { code } = await call(client, "cook", { recipe: "calamari", serves: 2 });
    const res = await fetch(fixture.ageUrl, { method: "POST", body: JSON.stringify({ code, days: 8 }) });
    expect(res.status).toBe(204);

    expect(await refused(client, "cook_next", { code })).toBe("This cook session expired. Start it again with cook('calamari').");
  });
});

describe("an elicitation answered late", () => {
  const logout = async (firstParty: string) => {
    const res = await fetch(`${fixture.issuer}/logout?scope=local`, { method: "POST", headers: { authorization: `Bearer ${firstParty}` } });
    expect(res.status).toBe(204);
  };

  it("goes on with the token of the request that brought the answer", async () => {
    const late = fixture.lateSessions[0]!;
    const headers = { authorization: `Bearer ${late.token}` };
    const client = await open(headers, async () => {
      // The token the call started with dies while the cook thinks; the client has a fresh one.
      await logout(late.firstParty);
      headers.authorization = `Bearer ${fixture.cookA}`;
      return { action: "accept", content: { answer: "yes" } };
    });
    const code = await atCheckpoint(client);

    expect(await call(client, "cook_next", { code })).toMatchObject({ step_number: 8, question: null });
  });

  it("leaves the question as text, not a sign-in error, when the token went bad meanwhile", async () => {
    const late = fixture.lateSessions[1]!;
    const client = await open(late.token, async () => {
      await logout(late.firstParty);
      return { action: "accept", content: { answer: "yes" } };
    });
    const code = await atCheckpoint(client);

    expect(await call(client, "cook_next", { code })).toMatchObject({
      step_number: 7,
      question: { text: "Is the sauce silky and coating the pasta?" },
    });
  });

  it("leaves the question as text when no answer comes in time", async () => {
    const client = await open(fixture.cookA, async () => {
      // Past ELICIT_TIMEOUT_SECONDS, which the test runtime sets to 3.
      await new Promise((resolve) => setTimeout(resolve, 4_500));
      return { action: "accept", content: { answer: "yes" } };
    });
    const code = await atCheckpoint(client);

    expect(await call(client, "cook_next", { code })).toMatchObject({ step_number: 7, question: { answers: ["yes", "partly", "no"] } });
    expect((await call(client, "cook_status", { code })).step_number).toBe(7);
  });
});
