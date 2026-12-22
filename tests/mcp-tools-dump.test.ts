import { env } from "cloudflare:workers";
import { expect, inject, it } from "vitest";
import { connect } from "./mcp-client.ts";

const fixture = inject("auth");

// scripts/dump-tools.sh reads these lines and saves them under docs/evals.
it.skipIf(env.DUMP_TOOLS !== "1")("prints the cook's and the owner's tools/list and the instructions", async () => {
  for (const [who, token] of [["cook", fixture.cookA], ["owner", fixture.owner]] as const) {
    const { client } = await connect(token);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    console.log(`TOOLS_JSON ${who} ${JSON.stringify(tools)}`);
    if (who === "cook") console.log(`INSTRUCTIONS_JSON ${JSON.stringify(client.getInstructions())}`);
  }
});
