import type { CallToolResult } from "@modelcontextprotocol/server";
import type { Answer } from "./errors.ts";

// The route tools a job replaces, by that job. A route's own words, which REST keeps, may name one:
// what MCP sends names the job instead.
const replacedBy: Record<string, string> = {
  create_recipe: "save_recipe",
  update_recipe: "save_recipe",
  create_technique: "save_technique",
  update_technique: "save_technique",
  list_drafts: "review_queue",
};
const oldName = new RegExp(`\\b(${Object.keys(replacedBy).join("|")})\\b`, "g");

export const inNewNames = (text: string) => text.replace(oldName, (name) => replacedBy[name]!);

// A job's answer in the new names: each text, and the structured copy of the first.
export function answerInNewNames(answer: Answer): Answer {
  const result = answer.result as CallToolResult;
  if (result.content === undefined) return answer;
  const content = result.content.map((item) => (item.type === "text" ? { ...item, text: inNewNames(item.text) } : item));
  const [first] = content;
  const structured = result.structuredContent !== undefined && first?.type === "text" ? { structuredContent: JSON.parse(first.text) } : {};
  return { ...answer, result: { ...result, content, ...structured } };
}
