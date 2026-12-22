import { describe, expect, it } from "vitest";
import { cookPrompt } from "../src/web/agent-prompt.ts";

describe("cookPrompt", () => {
  it("the prompt names the recipe and the server", () => {
    expect(cookPrompt({ id: "porchetta-crispy", title: "Crispy Porchetta" }, "https://mcp.sudo.food")).toBe(
      'Cook "Crispy Porchetta" with sudo.food. If sudo.food is not connected yet, add `https://mcp.sudo.food` as a remote MCP server and sign me in with my email. Open the recipe `porchetta-crispy`, fit it to my kitchen and how many we are, then walk me through it step by step and ask me at each checkpoint.',
    );
  });

  it("a title cannot break the prompt", () => {
    const prompt = cookPrompt({ id: "ribs", title: `Mama's "best"\nribs <b>` }, "https://mcp.sudo.food");
    expect(prompt.split("\n")).toHaveLength(1);
    expect(prompt).toContain(`Cook "Mama's 'best' ribs <b>" with sudo.food.`);
  });
});
