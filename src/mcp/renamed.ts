import type { CallToolResult } from "@modelcontextprotocol/server";
import { rewriteAfterSave } from "../api/routes/cooks.ts";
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

// The keys whose words sudo.food writes for the assistant. Every other key is data, such as an activity
// row's tool, and stays as stored.
const ownKeys = new Set(["message", "rewrite"]);
// Under untrusted_text, sudo.food's own words stand only at the end of a message, after the strangers'
// words it quotes.
const ownEndings = [rewriteAfterSave];

function endingInNewNames(text: string): string {
  const ending = ownEndings.find((own) => text.endsWith(own));
  return ending === undefined ? text : text.slice(0, -ending.length) + inNewNames(ending);
}

function ownWordsInNewNames(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ownWordsInNewNames);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => {
      if (key === "untrusted_text") {
        const message = (inner as { message?: unknown }).message;
        return [key, typeof message === "string" ? { ...(inner as object), message: endingInNewNames(message) } : inner];
      }
      return [key, ownKeys.has(key) && typeof inner === "string" ? inNewNames(inner) : ownWordsInNewNames(inner)];
    }),
  );
}

// A text of an answer in the new names: in a JSON answer, only sudo.food's own words; a plain text is all sudo.food's.
function textInNewNames(text: string): string {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return inNewNames(text);
  }
  return JSON.stringify(ownWordsInNewNames(json));
}

// A job's answer in the new names: each text, and the structured copy of the first.
export function answerInNewNames(answer: Answer): Answer {
  const result = answer.result as CallToolResult;
  if (result.content === undefined) return answer;
  const content = result.content.map((item) => (item.type === "text" ? { ...item, text: textInNewNames(item.text) } : item));
  const [first] = content;
  const structured = result.structuredContent !== undefined && first?.type === "text" ? { structuredContent: JSON.parse(first.text) } : {};
  return { ...answer, result: { ...result, content, ...structured } };
}
