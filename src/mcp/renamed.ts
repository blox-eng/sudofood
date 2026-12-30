import type { CallToolResult } from "@modelcontextprotocol/server";
import { rewriteAfterSave } from "../api/errors.ts";
import { type Answer, toolErrorFor } from "./errors.ts";

// The day the old tool names stop answering with what replaced them: 90 days after a release in the
// last days of 2026, with a few days' slack. After it, an old name is an unknown tool.
export const renamedUntil = "2027-04-01";

// Each route tool or job that went away, with the job that does its work now and how to call it for that work.
// A name with no job is not built yet.
export const oldNames: Record<string, { tool: string; how: string } | undefined> = {
  me: { tool: "get_me", how: "." },
  get_kitchen: { tool: "get_me", how: ": it gives the kitchen too." },
  put_kitchen: { tool: "save_kitchen", how: "." },
  update_kitchen: { tool: "save_kitchen", how: "." },
  list_recipes: { tool: "find_recipes", how: "." },
  get_recipe_version: { tool: "get_recipe", how: " with version." },
  list_recipe_versions: { tool: "get_recipe", how: ' with include: ["versions"].' },
  list_failure_modes: { tool: "get_recipe", how: ' with include: ["failure_modes"].' },
  list_techniques: { tool: "look_up", how: " with kind: techniques." },
  get_technique: { tool: "look_up", how: " with kind: techniques and id." },
  list_equipment: { tool: "look_up", how: " with kind: equipment." },
  get_equipment: { tool: "look_up", how: " with kind: equipment and id." },
  list_capabilities: { tool: "look_up", how: " with kind: capabilities." },
  list_ingredients: { tool: "look_up", how: " with kind: ingredients." },
  list_standards: { tool: "look_up", how: " with kind: standards." },
  get_conversion: { tool: "look_up", how: " with kind: conversions." },
  list_cooks: { tool: "find_cooks", how: "." },
  list_cook_steps: { tool: "get_cook", how: ": it gives the steps and next_step." },
  list_observations: { tool: "get_cook", how: ": it gives the observations." },
  list_replacements: { tool: "get_cook", how: " with swaps_for: the ingredient line." },
  list_attachments: { tool: "get_cook", how: ' with include: ["photos"].' },
  get_attachment: { tool: "get_cook", how: ' with include: ["photos"].' },
  get_attachment_content: { tool: "get_cook", how: ' with include: ["photos"]: each photo has its download_url.' },
  put_cook: { tool: "start_cook", how: "." },
  update_cook_step: { tool: "record_step", how: ". Call record_step with the same cook_id and n." },
  put_observation: { tool: "record_step", how: ": send answer, actual, failure_mode_id or note, with the cook as cook_id and the step as n." },
  replace_ingredient: { tool: "change_ingredient", how: "." },
  clear_replacement: { tool: "change_ingredient", how: " with clear: true." },
  swap_ingredient: { tool: "change_ingredient", how: "." },
  update_cook: { tool: "finish_cook", how: ". Add photos with add_photo." },
  delete_cook: { tool: "delete", how: " with kind: cook." },
  delete_attachment: { tool: "delete", how: " with kind: photo." },
  create_recipe: { tool: "save_recipe", how: " without id." },
  update_recipe: { tool: "save_recipe", how: " with id." },
  create_technique: { tool: "save_technique", how: " without id." },
  update_technique: { tool: "save_technique", how: " with id." },
  get_photo_link: { tool: "add_photo", how: " with upload_link: true." },
  prepare_attachment_upload: { tool: "add_photo", how: ": send the photo by link or as data." },
  confirm_attachment_upload: { tool: "add_photo", how: ": send the photo by link or as data." },
  get_shopping_list: undefined,
  list_exports: undefined,
  list_drafts: { tool: "review_queue", how: " with kind: drafts." },
  list_reports: { tool: "review_queue", how: " with kind: reports." },
  list_activity: { tool: "review_queue", how: " with kind: activity." },
  publish_draft: { tool: "decide_draft", how: " with decision: publish." },
  reject_draft: { tool: "decide_draft", how: " with decision: reject." },
  credit_recipe: { tool: "decide_draft", how: " with decision: credit." },
  hide_cook: { tool: "moderate", how: " with action: hide." },
  take_down_recipe: { tool: "moderate", how: " with action: take_down." },
  restore_recipe: { tool: "moderate", how: " with action: restore." },
  add_exemption: { tool: "set_grant", how: " with grant: limitless and action: add." },
  remove_exemption: { tool: "set_grant", how: " with grant: limitless and action: remove." },
  add_pool_pass: { tool: "set_grant", how: " with grant: pool_pass and action: add." },
  remove_pool_pass: { tool: "set_grant", how: " with grant: pool_pass and action: remove." },
};

const notBuilt = "This is not built yet. It is on the REST API at https://api.sudo.food when it is.";

// The tool error a call of an old name gets until renamedUntil, or undefined for any other name and after it.
export function renamedError(name: string): CallToolResult | undefined {
  if (!Object.hasOwn(oldNames, name) || Date.now() >= Date.parse(renamedUntil)) return undefined;
  const now = oldNames[name];
  return now === undefined ? toolErrorFor(501, undefined, notBuilt) : toolErrorFor(400, undefined, `\`${name}\` is now \`${now.tool}\`${now.how}`);
}

// sudo.food's own words that name an old tool name the job instead. me is also a word, as in /kitchens/me,
// so only a name with an underscore is swapped.
const swapped = Object.entries(oldNames).flatMap(([name, now]) => (now !== undefined && name.includes("_") ? [[name, now.tool] as const] : []));
const replacedBy = Object.fromEntries(swapped);
const oldName = new RegExp(`\\b(${swapped.map(([name]) => name).join("|")})\\b`, "g");

const inNewNames = (text: string) => text.replace(oldName, (name) => replacedBy[name]!);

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

// A JSON Schema's descriptions in the new names: a job takes some fields from a route, with the route's words.
export function descriptionsInNewNames(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(descriptionsInNewNames);
  if (typeof schema !== "object" || schema === null) return schema;
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, key === "description" && typeof value === "string" ? inNewNames(value) : descriptionsInNewNames(value)]));
}
