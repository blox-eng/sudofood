import { z } from "@hono/zod-openapi";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { routes as apiRoutes } from "../api/app.ts";
import { clip } from "../domain/text.ts";
import { type Answer, done, errorResult, refused } from "./errors.ts";
import type { State } from "./server.ts";
import { untrusted } from "./untrusted.ts";

type Args = Record<string, unknown>;

// What a job calls. answer runs a route as that route's own tool does, with its untrusted marking, its
// confirm form, the checkpoint and the vote. read runs a route bare, for a part the job marks and merges.
// state is the call's signed state, on the retry of a form or a question.
export type JobTools = {
  state: State | undefined;
  answer: (operationId: string, args: Args) => Promise<Answer>;
  read: (operationId: string, args: Args) => Promise<Response>;
};

// One tool for one thing a cook asks, over one or more routes. routes names every route it may call;
// parts names the keys it adds to its answer, by route, or by schema for a key the job works out itself.
// Any route that is not a part may give the answer.
export type Job = {
  name: string;
  title: string;
  description: string;
  effect: "read" | "write" | "destroy";
  idempotent: boolean;
  // As a route's x-access: "public" needs no live session, "cook" needs one, "owner" the owner's account.
  access: "public" | "cook" | "owner";
  input: z.ZodObject;
  routes: string[];
  parts?: Record<string, string | z.ZodType>;
  run: (args: Args, tools: JobTools) => Promise<Answer>;
};

// A tool's input: a strict object, so a misspelt key is refused with the names the tool takes.
export function strictInput(tool: string, shape: Record<string, z.ZodType>): z.ZodObject {
  const names = Object.keys(shape);
  const takes = names.length === 0 ? "takes no input" : `takes: ${names.join(", ")}`;
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys" ? `Unknown input ${issue.keys.map((key) => `'${clip(key)}'`).join(", ")}. ${tool} ${takes}.` : undefined,
  });
}

// A job calls only the routes it names: the parity test proves reach and access from them.
export function ownRoutes(job: Job, tools: JobTools): JobTools {
  const own = (operationId: string) => {
    if (!job.routes.includes(operationId)) throw new Error(`${job.name} calls ${operationId}, which its routes do not name`);
  };
  return {
    state: tools.state,
    answer: (operationId, args) => {
      own(operationId);
      return tools.answer(operationId, args);
    },
    read: (operationId, args) => {
      own(operationId);
      return tools.read(operationId, args);
    },
  };
}

// An answer from answer with parts added to its JSON; its other content, such as get_recipe's cover
// link, stays. A tool error or a form has no JSON to add to, so it passes as it is.
export function withParts(answer: Answer, parts: Args): Answer {
  if (answer.outcome !== "ok") return answer;
  const [first, ...rest] = (answer.result as CallToolResult).content;
  const json = first?.type === "text" ? (JSON.parse(first.text) as Args) : {};
  return done([{ type: "text", text: JSON.stringify({ ...json, ...parts }) }, ...rest]);
}

// A route's path or query fields, for a job that takes them as its own. Through app.ts, which loads the
// route modules in an order their imports of each other allow.
function fieldsOf(operationId: string, where: "params" | "query"): Record<string, z.ZodType> {
  const route = apiRoutes.find((candidate) => candidate.operationId === operationId) as { request?: Partial<Record<typeof where, z.ZodObject>> };
  return route.request?.[where]?.shape ?? {};
}

// A part's JSON with strangers' words under untrusted_text, as its route's own tool marks them.
const marked = async (operationId: string, res: Response) => JSON.parse(untrusted(operationId, await res.text())) as Args;
const merged = (answer: Args, parts: Args) => done([{ type: "text", text: JSON.stringify({ ...answer, ...parts }) }]);

const getMe: Job = {
  name: "get_me",
  title: "Who I am and my kitchen",
  description:
    "Returns the signed-in cook: account id, handle, level, score and what the next level takes, " +
    "and their kitchen (equipment, pantry and avoided techniques), or kitchen: null when none is saved yet. Needs a sudo.food sign-in.",
  effect: "read",
  idempotent: true,
  access: "cook",
  input: strictInput("get_me", {}),
  routes: ["me", "get_kitchen"],
  parts: { kitchen: "get_kitchen" },
  run: async (_args, { read }) => {
    const [me, kitchen] = await Promise.all([read("me", {}), read("get_kitchen", {})]);
    if (!me.ok) return errorResult(me);
    // No kitchen saved yet is an answer, not a failure.
    if (!kitchen.ok && kitchen.status !== 404) return errorResult(kitchen);
    return merged(await marked("me", me), { kitchen: kitchen.ok ? await marked("get_kitchen", kitchen) : null });
  },
};

const findRecipes: Job = {
  name: "find_recipes",
  title: "Find recipes",
  description:
    "Finds published recipes with a Lucene filter, for example total_minutes:[* TO 40] AND ingredients.tags:egg. " +
    "With a saved kitchen each recipe says whether it fits, fits with swaps, or what is missing; without one, what it needs. " +
    "Use it when the cook asks what to cook, then open one with get_recipe.",
  effect: "read",
  idempotent: true,
  access: "public",
  input: strictInput("find_recipes", fieldsOf("list_recipes", "query")),
  routes: ["list_recipes"],
  run: (args, { answer }) => answer("list_recipes", args),
};

const includes = { versions: "list_recipe_versions", failure_modes: "list_failure_modes" } as const;
type Include = keyof typeof includes;
const includeError = `include takes ${Object.keys(includes).join(", ")}.`;

const getRecipe: Job = {
  name: "get_recipe",
  title: "Open a recipe",
  description:
    "Opens a recipe: its ingredients in grams for the servings asked for, its steps and their checkpoints. version gives an old version as written. " +
    "include adds its versions, or the failure modes of its steps (symptoms, cause, fix) when the cook asks what went wrong. " +
    'Example: { id: "carbonara", servings: 2, include: ["failure_modes"] }. A figure listed in verify_fields is not yet verified; say so to the cook.',
  effect: "read",
  idempotent: true,
  access: "public",
  input: strictInput("get_recipe", {
    id: fieldsOf("get_recipe", "params").id!,
    servings: fieldsOf("get_recipe", "query").servings!,
    version: fieldsOf("get_recipe_version", "params").version!.optional().openapi({ description: "An old version's number: the version as written, at its base servings." }),
    include: z
      .array(z.enum(Object.keys(includes) as Include[], { error: includeError }), { error: includeError })
      .optional()
      .openapi({ description: "versions: the recipe's published versions. failure_modes: what can go wrong in its steps, and how to fix it." }),
    expand: fieldsOf("get_recipe", "query").expand!,
  }),
  routes: ["get_recipe", "get_recipe_version", ...Object.values(includes)],
  parts: includes,
  run: async (args, { answer, read }) => {
    const { id, servings, version, expand } = args;
    if (version !== undefined) {
      const current = servings !== undefined ? "servings" : expand !== undefined ? "expand" : undefined;
      if (current !== undefined) return refused(`${current} is for the current version: an old version is as written. Leave out version or ${current}.`);
    }
    const recipe = version === undefined ? await answer("get_recipe", { id, servings, expand }) : await answer("get_recipe_version", { id, version });
    const include = [...new Set((args.include ?? []) as Include[])];
    if (recipe.outcome !== "ok" || include.length === 0) return recipe;
    // The first page of each, as long as a page goes.
    const reads = await Promise.all(include.map((key) => read(includes[key], { id, limit: 100 })));
    const failure = reads.find((res) => !res.ok);
    if (failure !== undefined) return errorResult(failure);
    const parts = await Promise.all(include.map(async (key, i) => [key, await marked(includes[key], reads[i]!)] as const));
    return withParts(recipe, Object.fromEntries(parts));
  },
};

const kinds = ["techniques", "equipment", "capabilities", "ingredients", "standards", "conversions"] as const;
type Kind = (typeof kinds)[number];
type Way = "one" | "list" | "convert";
// Each kind's routes: one by its id, the list, or a measure converted.
const lookUps: Record<Kind, Partial<Record<Way, string>>> = {
  techniques: { one: "get_technique", list: "list_techniques" },
  equipment: { one: "get_equipment", list: "list_equipment" },
  capabilities: { list: "list_capabilities" },
  ingredients: { list: "list_ingredients" },
  standards: { list: "list_standards" },
  conversions: { convert: "get_conversion" },
};
const wayFields: Record<Way, string[]> = { one: ["id", "expand"], list: ["filter", "sort", "limit", "next"], convert: ["from", "ingredient"] };
const takes = (kind: Kind, field: string) => (Object.keys(lookUps[kind]) as Way[]).find((way) => wayFields[way].includes(field));
const either = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`);

// The kind a field is for: this kind read the other way, or the other kinds that take it.
function fieldFor(field: string, kind: Kind): string {
  const way = takes(kind, field);
  if (way !== undefined) return `${field} is for kind ${kind} ${way === "one" ? "with" : "without"} id.`;
  return `${field} is for kind ${either(kinds.filter((other) => takes(other, field) !== undefined))}.`;
}

const limitError = "limit must be a whole number from 1 to 100.";

const lookUp: Job = {
  name: "look_up",
  title: "Look up kitchen knowledge",
  description:
    "Looks up kitchen knowledge by kind: techniques, equipment, capabilities, ingredients, standards (safe core temperatures, " +
    "with rest times and sources) or conversions (a measure to grams, °F to °C and back). With id, a technique or a piece of equipment " +
    "is read alone; without it, a kind is listed, with filter, sort, limit and next. " +
    'Examples: { kind: "standards", filter: "kind:pork" }; { kind: "conversions", from: "2 cups", ingredient: "flour" }.',
  effect: "read",
  idempotent: true,
  access: "public",
  input: strictInput("look_up", {
    kind: z.enum(kinds, { error: `kind is one of: ${kinds.join(", ")}.` }).openapi({ description: "What to look up." }),
    id: z.string().optional().openapi({ description: "A technique's or a piece of equipment's id, such as sear.", example: "sear" }),
    expand: fieldsOf("get_recipe", "query").expand!,
    filter: z.string().optional().openapi({ description: "A Lucene filter on a list, such as kind:pork for standards or tags:pork for ingredients." }),
    sort: z.string().optional().openapi({ description: "Fields to sort a list by, comma-separated; a leading - sorts descending." }),
    limit: z.int({ error: limitError }).min(1, { error: limitError }).max(100, { error: limitError }).optional().openapi({ description: "How many items, 1 to 100. Defaults to 20." }),
    next: z.string().optional().openapi({ description: "The next of the page before." }),
    from: fieldsOf("get_conversion", "query").from!.optional(),
    ingredient: fieldsOf("get_conversion", "query").ingredient!,
  }),
  routes: Object.values(lookUps).flatMap((routes) => Object.values(routes)),
  run: async (args, { answer }) => {
    const { kind, ...fields } = args as Args & { kind: Kind };
    const way: Way = kind === "conversions" ? "convert" : fields.id !== undefined ? "one" : "list";
    const route = lookUps[kind][way];
    if (route === undefined) return refused(fieldFor("id", kind));
    const stray = Object.keys(fields).find((field) => fields[field] !== undefined && !wayFields[way].includes(field));
    if (stray !== undefined) return refused(fieldFor(stray, kind));
    return answer(route, fields);
  },
};

const findCooks: Job = {
  name: "find_cooks",
  title: "Find cooks",
  description:
    "Finds cooks: everyone's done cooks and, signed in, the cook's own, in progress too. Filter with Lucene, " +
    "for example recipe_id:carbonara AND rating:[4 TO 5], or status:cooking for the cook's own cook in progress.",
  effect: "read",
  idempotent: true,
  access: "public",
  input: strictInput("find_cooks", fieldsOf("list_cooks", "query")),
  routes: ["list_cooks"],
  run: (args, { answer }) => answer("list_cooks", args),
};

const cookIncludeError = "include takes photos.";

const getCook: Job = {
  name: "get_cook",
  title: "Open a cook",
  description:
    "Opens a cook: the cook, its steps with each state, next_step (the first step still to do, or null when all are done) and its observations. " +
    "Use it for next step and what is left. swaps_for adds swaps, what can stand in for that ingredient line; include photos adds the cook's photos " +
    'and each observation\'s, with their download_url. Example: { id: "<cook id>", swaps_for: "guanciale" }. ' +
    "A done cook is anyone's to read; one in progress is its cook's alone.",
  effect: "read",
  idempotent: true,
  access: "public",
  input: strictInput("get_cook", {
    id: fieldsOf("get_cook", "params").id!,
    swaps_for: fieldsOf("list_replacements", "params")
      .line!.optional()
      .openapi({ description: "An ingredient line's id, such as guanciale: adds what can replace it in this kitchen. Needs a sudo.food sign-in." }),
    include: z
      .array(z.enum(["photos"], { error: cookIncludeError }), { error: cookIncludeError })
      .optional()
      .openapi({ description: "photos: the cook's photos and each observation's, with their download_url." }),
  }),
  routes: ["get_cook", "list_cook_steps", "list_observations", "list_replacements"],
  parts: { steps: "list_cook_steps", next_step: z.looseObject({}).nullable(), observations: "list_observations", swaps: "list_replacements" },
  run: async (args, { answer, read }) => {
    const { id, swaps_for } = args;
    const expand = (args.include as string[] | undefined)?.includes("photos") ? "attachments" : undefined;
    const cook = await answer("get_cook", { id, expand });
    if (cook.outcome !== "ok") return cook;
    // The first page of each, as long as a page goes: a recipe has fewer steps.
    const reads = await Promise.all([
      read("list_cook_steps", { id, limit: 100 }),
      read("list_observations", { id, limit: 100, expand }),
      ...(swaps_for === undefined ? [] : [read("list_replacements", { id, line: swaps_for, limit: 100 })]),
    ]);
    const failure = reads.find((res) => !res.ok);
    if (failure !== undefined) return errorResult(failure);
    const [steps, observations, swaps] = reads;
    const stepPage = await marked("list_cook_steps", steps!);
    return withParts(cook, {
      steps: stepPage,
      next_step: (stepPage.items as Args[]).find((step) => step.state === "todo") ?? null,
      observations: await marked("list_observations", observations!),
      ...(swaps !== undefined && { swaps: await marked("list_replacements", swaps) }),
    });
  },
};

export const jobs: Job[] = [getMe, findRecipes, getRecipe, lookUp, findCooks, getCook];
