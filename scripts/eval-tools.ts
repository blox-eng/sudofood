// Sends the 13 requests of src/eval/grade.ts to the Claude API with a saved MCP tool list and the server
// instructions, and writes which tool the model calls first and how many calls it makes.
// Usage: node scripts/eval-tools.ts <old|new> <tools.json> <instructions.json> <report.md>
// The API key comes from ANTHROPIC_API_KEY only.

import { readFileSync, writeFileSync } from "node:fs";
import { grade, type List, requestOf, requests, type Transcript } from "../src/eval/grade.ts";

const model = "claude-sonnet-5-5";
const maxTurns = 4;
// The eval measures tool choice, not a real cook, so every tool call succeeds.
const fakeResult = '{"ok": true}';

type McpTool = { name: string; description?: string; inputSchema: object };
type ApiTool = { name: string; description?: string; input_schema: object };
type Block = { type: string; id?: string; name?: string };

export const toApiTools = (tools: McpTool[]): ApiTool[] =>
  tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema }));

export function reportOf(toolsFile: string, list: List, transcripts: Transcript[]): string {
  const rows = transcripts.map((transcript) => {
    const { firstRight, calls, avoided } = grade(transcript, requests, list);
    const { n, text } = requestOf(transcript.request, requests);
    return { n, text, firstRight, calls, avoided, names: transcript.calls.join(", ") || "none" };
  });
  const right = rows.filter((row) => row.firstRight).length;
  const total = rows.reduce((sum, row) => sum + row.calls, 0);
  return [
    `# Eval: ${toolsFile}`,
    "",
    `Model ${model}, graded against the ${list} list, at most ${maxTurns} turns, every tool call answered ${fakeResult}.`,
    "",
    "| # | Request | Calls made | First right | Calls |",
    "|---|---|---|---|---|",
    ...rows.map((row) => `| ${row.n} | ${row.text} | ${row.names} | ${row.firstRight ? "yes" : "no"} | ${row.calls} |`),
    "",
    `Right first tool: ${right} of ${rows.length}. Total calls: ${total}.`,
    ...rows.filter((row) => !row.avoided).map((row) => `\nRequest ${row.n} called a tool it must never call.`),
    "",
  ].join("\n");
}

async function message(key: string, body: object): Promise<{ content: Block[]; stop_reason: string }> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`The Claude API answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as { content: Block[]; stop_reason: string };
}

async function transcriptOf(key: string, n: number, text: string, tools: ApiTool[], system: string): Promise<Transcript> {
  const messages: object[] = [{ role: "user", content: text }];
  const calls: string[] = [];
  for (let turn = 0; turn < maxTurns; turn++) {
    const answer = await message(key, { model, max_tokens: 1024, system, tools, messages });
    const uses = answer.content.filter((block) => block.type === "tool_use");
    calls.push(...uses.map((use) => use.name ?? ""));
    if (answer.stop_reason !== "tool_use") break;
    messages.push({ role: "assistant", content: answer.content });
    messages.push({ role: "user", content: uses.map((use) => ({ type: "tool_result", tool_use_id: use.id, content: fakeResult })) });
  }
  return { request: n, calls };
}

if (import.meta.main) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    console.error("ANTHROPIC_API_KEY is not set. Export it in this shell for the run; the script reads the key from nowhere else.");
    process.exit(1);
  }
  const [list, toolsFile, instructionsFile, reportFile] = process.argv.slice(2);
  if ((list !== "old" && list !== "new") || !toolsFile || !instructionsFile || !reportFile) {
    console.error("Usage: node scripts/eval-tools.ts <old|new> <tools.json> <instructions.json> <report.md>");
    process.exit(1);
  }
  const tools = toApiTools(JSON.parse(readFileSync(toolsFile, "utf8")) as McpTool[]);
  const system = JSON.parse(readFileSync(instructionsFile, "utf8")) as string;
  const transcripts: Transcript[] = [];
  for (const { n, text } of requests) transcripts.push(await transcriptOf(key, n, text, tools, system));
  writeFileSync(reportFile, reportOf(toolsFile, list, transcripts));
  console.log(`Wrote ${reportFile}.`);
}
