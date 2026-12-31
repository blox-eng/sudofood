import { z } from "@hono/zod-openapi";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { routes as apiRoutes } from "../api/app.ts";
import { clip } from "../domain/text.ts";
import { problemType } from "../api/errors.ts";
import { noCook } from "../api/routes/cooks.ts";
import { type Answer, done, errorResult, failed, refused } from "./errors.ts";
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

// A tool's input: a strict object, so a misspelt key is refused with the names the tool takes. elsewhere
// gives the words for a key another tool takes, such as attachment_ids, which only add_photo takes.
export function strictInput(tool: string, shape: Record<string, z.ZodType>, elsewhere: Record<string, string> = {}): z.ZodObject {
  const names = Object.keys(shape);
  const takes = names.length === 0 ? "takes no input" : `takes: ${names.join(", ")}`;
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const moved = issue.keys.find((key) => Object.hasOwn(elsewhere, key));
      return moved !== undefined ? elsewhere[moved] : `Unknown input ${issue.keys.map((key) => `'${clip(key)}'`).join(", ")}. ${tool} ${takes}.`;
    },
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

// A route's path, query or JSON body fields, for a job that takes them as its own. Through app.ts, which
// loads the route modules in an order their imports of each other allow.
function fieldsOf(operationId: string, where: "params" | "query" | "body"): Record<string, z.ZodType> {
  type Request = Partial<Record<"params" | "query", z.ZodObject>> & { body?: { content: Record<string, { schema: z.ZodObject }> } };
  const { request } = apiRoutes.find((candidate) => candidate.operationId === operationId) as { request?: Request };
  const fields = where === "body" ? request?.body?.content["application/json"]?.schema : request?.[where];
  return fields?.shape ?? {};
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
const swapsForOwnCook = "swaps_for is for your own cook. This cook is another cook's, so it has no swaps for you.";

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
    const [steps, observations, swaps] = await Promise.all([
      read("list_cook_steps", { id, limit: 100 }),
      read("list_observations", { id, limit: 100, expand }),
      swaps_for === undefined ? undefined : read("list_replacements", { id, line: swaps_for, limit: 100 }),
    ]);
    // Swaps are for the cook's own cook: another cook's done cook reads, but has none for the caller.
    const notOwn = swaps?.status === 404 && ((await swaps.clone().json()) as { detail?: string }).detail === noCook(String(id)).message;
    const failure = [steps, observations, ...(swaps === undefined || notOwn ? [] : [swaps])].find((res) => !res.ok);
    if (failure !== undefined) return errorResult(failure);
    const stepPage = await marked("list_cook_steps", steps);
    const answered = withParts(cook, {
      steps: stepPage,
      next_step: (stepPage.items as Args[]).find((step) => step.state === "todo") ?? null,
      observations: await marked("list_observations", observations),
      ...(swaps !== undefined && { swaps: notOwn ? null : await marked("list_replacements", swaps) }),
    });
    if (!notOwn) return answered;
    return done([...(answered.result as CallToolResult).content, { type: "text", text: JSON.stringify({ message: swapsForOwnCook }) }]);
  },
};

const saveKitchen: Job = {
  name: "save_kitchen",
  title: "Save my kitchen",
  description:
    "Saves the cook's kitchen: equipment, pantry and avoided techniques, by look_up's ids. Each list sent replaces that list and the others stay, " +
    "so send the whole new list, such as every equipment id with the new one added; the first save creates the kitchen, with a list left out empty. " +
    "For a barcode, read the product yourself from https://world.openfoodfacts.org/api/v2/product/ followed by the barcode, at most 15 requests a minute. " +
    "When Open Food Facts does not know it, say so, ask the cook what it is, and change nothing. Match its categories to the ingredients' codes (look_up kind ingredients): " +
    "when several kinds match, ask which; when none, ask, and if no kind fits say sudo.food doesn't have that ingredient yet. " +
    "Take a grade only from a label that matches grade_codes; else save no grade and say: no grade on the label. " +
    "Save the kind, the grade and the barcode in the pantry item's codes. sudo.food stores codes only. " +
    "Show 'Open Food Facts codes © Open Food Facts contributors, ODbL' wherever you show a code. Needs a sudo.food sign-in.",
  effect: "write",
  idempotent: false,
  access: "cook",
  input: strictInput("save_kitchen", fieldsOf("update_kitchen", "body")),
  routes: ["update_kitchen", "put_kitchen"],
  run: async (args, { answer }) => {
    const changed = await answer("update_kitchen", args);
    // No kitchen saved yet: the first save creates it, with the lists not sent empty (put_kitchen's defaults).
    return changed.code === "NOT_FOUND" ? answer("put_kitchen", args) : changed;
  },
};

const startCook: Job = {
  name: "start_cook",
  title: "Start a cook",
  description:
    "Starts a cook of a published recipe for the cook's kitchen and servings, under an id you choose: a new UUID. " +
    "Start one for a cook who will change ingredients too, then make each change with change_ingredient. " +
    "The same id and body again return the same cook, so a retry is safe. When the kitchen lacks what the recipe needs, the cook does not start: " +
    "the answer names what is missing and up to two recipes that fit. Without a saved kitchen the recipe is cooked as written. " +
    'Example: { id: "<new UUID>", recipe_id: "carbonara", servings: 2 }. Needs a sudo.food sign-in.',
  effect: "write",
  idempotent: true,
  access: "cook",
  input: strictInput("start_cook", { ...fieldsOf("put_cook", "params"), ...fieldsOf("put_cook", "body") }),
  routes: ["put_cook"],
  run: (args, { answer }) => answer("put_cook", args),
};

const changeIngredient: Job = {
  name: "change_ingredient",
  title: "Change an ingredient",
  description:
    "Changes one ingredient of the cook's cook while it cooks. With line: a swap_id (get_cook's swaps_for lists them), an ingredient_id or the cook's own name swaps it, " +
    "grams alone changes its amount, left_out: true leaves it out, and clear: true puts the recipe's back, or takes out one the cook added. " +
    "With no line, name, tags and grams add an ingredient to step. Always send tags for meat, fish, egg or dairy: a step that heats it then takes its safe target. " +
    "Read the steps' replacement_notes to the cook, and ask what message says. Returns the cook. " +
    'Examples: { id: "<cook id>", line: "guanciale", ingredient_id: "pork" }; { id: "<cook id>", name: "honey", grams: 10, step: 2 }. Needs a sudo.food sign-in.',
  effect: "write",
  idempotent: true,
  access: "cook",
  input: strictInput("change_ingredient", {
    id: fieldsOf("replace_ingredient", "params").id!,
    line: fieldsOf("replace_ingredient", "params").line!.optional().openapi({ description: "The ingredient's id in the cook. Leave it out to add one." }),
    clear: z.literal(true, { error: "clear is true, or left out." }).optional().openapi({ description: "true undoes the change." }),
    ...fieldsOf("replace_ingredient", "body"),
    tags: fieldsOf("add_ingredient", "body").tags!,
    step: fieldsOf("add_ingredient", "body").step!,
  }),
  routes: ["replace_ingredient", "clear_replacement", "add_ingredient"],
  run: async (args, { answer }) => {
    const { id, line, clear, ...change } = args;
    const sent = Object.keys(change).filter((field) => change[field] !== undefined);
    if (line === undefined) {
      if (clear || change.left_out) return refused("Send line too: the ingredient of the cook to change.");
      if (change.name === undefined || sent.some((field) => !["name", "tags", "grams", "step"].includes(field))) {
        return refused("To add an ingredient, send its name, tags and grams.");
      }
      return answer("add_ingredient", { id, ...change });
    }
    if (clear) {
      if (sent.length > 0) return refused('clear puts the recipe\'s own ingredient back: send only id, line and clear. Example: { id, line: "guanciale", clear: true }.');
      return answer("clear_replacement", { id, line });
    }
    if (change.step !== undefined) return refused("step is for an ingredient you add. To add one, leave out line; else leave out step.");
    const other = sent.find((field) => field !== "left_out");
    if (change.left_out && other !== undefined) return refused(`left_out leaves the ingredient out: send it alone, or send ${other} without it.`);
    return answer("replace_ingredient", { id, line, ...change });
  },
};

const { attachment_ids: _photos, confirm: _confirm, ...finishFields } = fieldsOf("update_cook", "body");

const finishCook: Job = {
  name: "finish_cook",
  title: "Finish a cook",
  description:
    "Finishes the cook's cook: status done (the cook becomes public) or abandoned, a rating of 1 to 5, and notes. On a done cook it also adds or changes " +
    "the rating, the notes and, on someone else's recipe, a vote (up or down) with a vote_comment, public with the cook's handle. " +
    "A cook with changed ingredients becomes the cook's own variation when it is done, live at once and credited to their handle. " +
    "A client that shows forms asks the cook, so leave as_variation out. Without forms, ask the cook first and send their answer: as_variation: false keeps it a cook only. " +
    "Give the cook variation's url, or tell them what no_variation says. notes stay on the cook; variation_note shows on the variation. " +
    'Example: { id: "<cook id>", status: "done", rating: 5, notes: "a bit salty" }. Add photos with add_photo. Needs a sudo.food sign-in.',
  effect: "write",
  idempotent: false,
  access: "cook",
  input: strictInput("finish_cook", { ...fieldsOf("update_cook", "params"), ...finishFields }, { attachment_ids: "Add photos with add_photo." }),
  routes: ["update_cook"],
  run: (args, { answer }) => answer("update_cook", args),
};

// The words for an answer that is not one of a checkpoint's: a cook-written checkpoint's answers are its author's words.
export const notAnAnswer = (answers: string[], byCook: boolean) =>
  refused(`That is not one of this checkpoint's answers. Ask the cook again, and record ${byCook ? "one of the checkpoint's answers" : answers.join(", ")} with record_step as answer.`);

const { step: _step, attachment_ids: _stepPhotos, ...seenFields } = fieldsOf("put_observation", "body");
type CookRead = { recipe_id: string; recipe_written_by_cook: boolean; body: { steps: { checkpoint?: { answers: string[] } }[] } };

// A checkpoint's answer has the checkpoint's id. Any other observation's id comes from its body, so the
// same body sent again is the same observation.
async function observationId(n: number, body: Args): Promise<string> {
  if (body.answer !== undefined) return `checkpoint-${n}`;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(body))));
  return `step-${n}-${[...hash.slice(0, 6)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

const recordStep: Job = {
  name: "record_step",
  title: "Record a step",
  description:
    "Records one step of the cook's cook: state done moves the cook on, todo goes back to the step. answer is the cook's answer to the step's checkpoint; " +
    "actual (measures such as core_c), failure_mode_id (get_recipe's include failure_modes lists them) and note record what the cook measured or saw. " +
    "Returns the cook, next_step (the step to do next, or null once all are done), and the failure mode with its fix. " +
    "Marking a step with a checkpoint done asks its question: as a form your client shows, or as text; then send the cook's answer with record_step as answer. " +
    'Example: { cook_id: "<cook id>", n: 3, state: "done" }. Add photos with add_photo. Needs a sudo.food sign-in.',
  effect: "write",
  idempotent: true,
  access: "cook",
  input: strictInput(
    "record_step",
    {
      cook_id: fieldsOf("update_cook_step", "params").id!,
      n: fieldsOf("update_cook_step", "params").n!,
      state: fieldsOf("update_cook_step", "body").state!.optional(),
      ...seenFields,
    },
    { attachment_ids: "Add photos with add_photo, with this step as place." },
  ),
  routes: ["get_cook", "put_observation", "update_cook_step", "list_cook_steps", "list_failure_modes"],
  // next_step is one step of list_cook_steps, and failure_mode one failure mode of list_failure_modes.
  parts: { observation: "put_observation", next_step: "list_cook_steps", failure_mode: "list_failure_modes" },
  run: async (args, { state: retry, answer, read }) => {
    const { cook_id: id, n, state: mark } = args;
    const step = Number(n);
    const withNext = async (cook: Answer, parts: Args = {}) => {
      if (cook.outcome !== "ok") return cook;
      const res = await read("list_cook_steps", { id, filter: "state:todo", limit: 1 });
      if (!res.ok) return errorResult(res);
      return withParts(cook, { ...parts, next_step: ((await marked("list_cook_steps", res)).items as Args[])[0] ?? null });
    };
    // The retry of a checkpoint's form: its answer is recorded where the step is marked.
    if (retry !== undefined) return withNext(await answer("update_cook_step", { id, n, state: mark }));

    const body = Object.fromEntries(Object.keys(seenFields).flatMap((key) => (args[key] === undefined ? [] : [[key, args[key]]])));
    if (body.answer !== undefined && mark === "todo") {
      return refused(`answer is for a step you mark done. Mark step ${step} done, then answer. Example: { cook_id: "<cook id>", n: ${step}, state: "done", answer: "yes" }.`);
    }
    if (mark === undefined && Object.keys(body).length === 0) {
      return refused(`Send state, or what the cook saw: answer, actual, failure_mode_id or note. Example: { cook_id: "<cook id>", n: ${step}, state: "done" }.`);
    }

    // The cook as it stands: the answer without a mark, and the checkpoint and the recipe an observation names.
    let cookText: string | undefined;
    if (mark === undefined || body.answer !== undefined || body.failure_mode_id !== undefined) {
      const res = await read("get_cook", { id });
      if (!res.ok) return errorResult(res);
      cookText = await res.text();
    }
    const cook = cookText === undefined ? undefined : (JSON.parse(cookText) as CookRead);
    if (cook !== undefined && body.answer !== undefined) {
      const checkpoint = cook.body.steps[step - 1]?.checkpoint;
      if (checkpoint === undefined) return refused(`Step ${step} has no checkpoint to answer. Record what the cook saw as note.`);
      if (!checkpoint.answers.includes(String(body.answer))) return notAnAnswer(checkpoint.answers, cook.recipe_written_by_cook);
    }

    const parts: Args = {};
    if (Object.keys(body).length > 0) {
      const res = await read("put_observation", { id, obsId: await observationId(step, body), step, ...body });
      // The first answer to a checkpoint stands: record_step takes no id to store a second one under.
      if (res.status === 409 && body.answer !== undefined && ((await res.clone().json()) as { type?: string }).type === problemType("id-in-use")) {
        return failed(
          409,
          `Step ${step}'s checkpoint already has the cook's answer, and it stands. Record what changed as note, without answer. Example: { cook_id: "<cook id>", n: ${step}, note: "it split after all" }.`,
        );
      }
      if (!res.ok) return errorResult(res);
      parts.observation = await marked("put_observation", res);
    }
    if (cook !== undefined && body.failure_mode_id !== undefined) {
      const res = await read("list_failure_modes", { id: cook.recipe_id, limit: 100 });
      if (!res.ok) return errorResult(res);
      const { items } = (await res.json()) as { items: Args[] };
      const mode = items.find((item) => item.step === step && item.id === body.failure_mode_id);
      parts.failure_mode = mode === undefined ? null : (JSON.parse(untrusted("list_failure_modes", JSON.stringify({ items: [mode] }))) as { items: Args[] }).items[0];
    }

    if (mark !== undefined) return withNext(await answer("update_cook_step", { id, n, state: mark }), parts);
    return withNext(done([{ type: "text", text: untrusted("get_cook", cookText!) }]), parts);
  },
};

const deletes = { cook: "delete_cook", photo: "delete_attachment" } as const;
type Deletable = keyof typeof deletes;

const deleteJob: Job = {
  name: "delete",
  title: "Delete my cook or my photo",
  description:
    "Deletes one of the cook's own cooks, done or not, with its observations (kind cook), or one of their photos, whose download addresses stop working at once (kind photo). " +
    'It cannot be undone: ask the cook first. Example: { kind: "cook", id: "<cook id>" }. Needs a sudo.food sign-in.',
  effect: "destroy",
  idempotent: true,
  access: "cook",
  input: strictInput("delete", {
    kind: z.enum(Object.keys(deletes) as Deletable[], { error: `kind is one of: ${Object.keys(deletes).join(", ")}.` }).openapi({ description: "What to delete." }),
    id: z.string().openapi({ description: "The cook's or the photo's id, a UUID." }),
  }),
  routes: Object.values(deletes),
  run: (args, { answer }) => answer(deletes[args.kind as Deletable], { id: args.id }),
};

const addPhoto: Job = {
  name: "add_photo",
  title: "Add photos",
  description:
    "Adds photos to the cook's own cook (cook_id), own recipe (recipe_id) or own technique draft (technique_id). There are three ways to send them: link, a public http or https address sudo.food fetches; " +
    "data, the file in base64, only for an image under about 45 KB; or upload_link: true with no photos, for a cook or a recipe, which answers an address for the cook to open on their phone, " +
    "signed in to sudo.food, where they send up to 10 photos at once and pick each one's place, for 24 hours; with place: [\"step:3\"] they go on that step. You cannot read a photo on the cook's phone: send them an upload_link for it. " +
    "place says where each photo goes. On a recipe: cover shows first on the recipe page and in lists; gallery shows only on the recipe page; step:N shows under step N " +
    "on the recipe page and in that step while cooking, and makes a new version of a live recipe. On a cook: cook shows on the cook; step:N on that step's observation. On a technique: technique. " +
    "A cook's photos are its cook's alone until it is done, then show on the recipe page it cooked. Without place, a client that shows forms asks the cook; " +
    "else the answer lists the places to ask the cook about. Photos already there stay. At most 10 photos and 20 MB in one call, each JPEG, PNG or WebP under 5 MB, " +
    'stored without GPS or other metadata. Example: { cook_id: "<cook id>", photos: [{ link: "https://example.com/pan.jpg" }], place: ["step:2"] }. Needs a sudo.food sign-in.',
  effect: "write",
  idempotent: false,
  access: "cook",
  input: strictInput("add_photo", fieldsOf("add_photo", "body")),
  routes: ["add_photo"],
  run: (args, { answer }) => answer("add_photo", args),
};

const saveRecipe: Job = {
  name: "save_recipe",
  title: "Write a recipe",
  description:
    "Writes the cook's own recipe. Not for cooking with changes: use start_cook, then change_ingredient. Without id it sends a new recipe as a draft, version 1: the fields of get_recipe's body, in grams for base_servings; " +
    "based_on names the published recipe it is a variation of. With id it changes the fields sent (each replaces the one before): a draft changes in place, " +
    "and a live recipe's change goes live at once as a new version. attachment_ids replaces the whole list of the recipe's photos; to add a photo, use add_photo. " +
    "A variation asks first: a client that shows forms asks the cook what changed. Without forms, a step that still names an ingredient the recipe no longer has " +
    "writes nothing and is named: rewrite it, or ask the cook and call again with confirm: true; confirm: false only previews. Put a new recipe live with publish_recipe. " +
    'Example: { id: "<recipe id>", total_minutes: 30 }. Needs a sudo.food sign-in.',
  effect: "write",
  idempotent: false,
  access: "cook",
  input: strictInput("save_recipe", {
    id: fieldsOf("update_recipe", "params").id!.optional().openapi({ description: "Your recipe's id, to change it. Leave it out to send a new recipe." }),
    ...fieldsOf("update_recipe", "body"),
    based_on: fieldsOf("create_recipe", "body").based_on!,
  }),
  routes: ["create_recipe", "update_recipe"],
  run: async (args, { answer }) => {
    const { id, ...recipe } = args;
    if (id === undefined) return answer("create_recipe", recipe);
    if (recipe.based_on !== undefined) return refused('based_on is for a new recipe: leave out id. Example: { title: "My carbonara", based_on: "carbonara", ... }.');
    return answer("update_recipe", args);
  },
};

const saveCookAsRecipe: Job = {
  name: "save_cook_as_recipe",
  title: "Save my cook as my version",
  description:
    "Saves the cook's done cook as their own variation of its recipe, live at once at its own address, credited to their handle: each swapped ingredient as its swap, " +
    "each time, temperature or number recorded with record_step, and their note. finish_cook does this by itself for a cook with changed ingredients. " +
    "Use this for a cook kept as a cook only, a done cook with no change, or when no_variation says so. Their photos come along: a step's under that step, the cook's own on the recipe, " +
    "the first as the cover; a recipe holds 50, and photo_note says when some stayed behind. A core temperature below the safe one is never published: kept says where. " +
    "A client that shows forms asks the cook first, with what changed from the version cooked. Without forms it saves at once, unless a step still names an ingredient " +
    "the variation no longer has, or only a later step can heat a raw food the cook added: then it writes nothing and names the steps; ask the cook, call again with confirm: true, then rewrite them with save_recipe. " +
    "Saving the same cook again answers the same variation; change its title or note with save_recipe. Uses one of the cook's daily drafts. Give the cook the url. " +
    'Example: { id: "<cook id>", title: "Carbonara with bacon" }. Needs a sudo.food sign-in.',
  effect: "write",
  idempotent: false,
  access: "cook",
  input: strictInput("save_cook_as_recipe", { ...fieldsOf("save_cook_as_recipe", "params"), ...fieldsOf("save_cook_as_recipe", "body") }),
  routes: ["save_cook_as_recipe"],
  run: (args, { answer }) => answer("save_cook_as_recipe", args),
};

// REST callers may name the address; an assistant never does, and never asks the cook about one.
const { slug: _, ...publicationFields } = fieldsOf("publish_recipe", "body");

const publishRecipe: Job = {
  name: "publish_recipe",
  title: "Put my recipe live",
  description:
    "Puts the newest draft version of the cook's recipe live, where anyone can read and cook it. Not for cooking with changes: use start_cook, then change_ingredient. sudo.food makes a new recipe's address from its title; " +
    "a live recipe keeps its own. It asks first: a client that shows forms asks the cook; without forms, message is the question to ask the cook, " +
    "then call again with confirm: true. Uses none of the cook's daily drafts. Once it is live, give the cook the url. " +
    'Example: { id: "<recipe id>", confirm: true }. Needs a sudo.food sign-in.',
  effect: "write",
  idempotent: false,
  access: "cook",
  input: strictInput("publish_recipe", { ...fieldsOf("publish_recipe", "params"), ...publicationFields }),
  routes: ["publish_recipe"],
  run: (args, { answer }) => answer("publish_recipe", args),
};

const saveTechnique: Job = {
  name: "save_technique",
  title: "Write a technique",
  description:
    "Writes the cook's own technique draft. Without id it sends a new one: its name, principle, parameters, the capabilities it needs, whether it heats food, " +
    "its failure modes and grade hints; anyone with its id reads it, marked draft, and the owner publishes or rejects it. With id it changes the fields sent of the draft; " +
    "a published technique is the owner's to change. attachment_ids sets its photos, which show on the technique (look_up kind techniques with its id and expand attachments); to add a photo, use add_photo. " +
    'Example: { name: "Reverse sear", principle: "A low oven, then a hot pan: the inside cooks evenly and the outside browns.", heats: true }. Needs a sudo.food sign-in.',
  effect: "write",
  idempotent: false,
  access: "cook",
  input: strictInput("save_technique", {
    id: fieldsOf("update_technique", "params").id!.optional().openapi({ description: "Your technique draft's id, to change it. Leave it out to send a new one." }),
    ...fieldsOf("update_technique", "body"),
  }),
  routes: ["create_technique", "update_technique"],
  run: async (args, { answer }) => {
    const { id, ...technique } = args;
    return id === undefined ? answer("create_technique", technique) : answer("update_technique", args);
  },
};

const reportCook: Job = {
  name: "report_cook",
  title: "Report a cook",
  description:
    "Reports another cook's done, public cook that is abusive or unsafe to sudo.food's owner, who may hide or delete it. Once per cook for each account, 10 a day. " +
    'Example: { id: "<cook id>", reason: "It tells you to serve the chicken pink." }. Needs a sudo.food sign-in.',
  effect: "write",
  idempotent: false,
  access: "cook",
  input: strictInput("report_cook", { ...fieldsOf("report_cook", "params"), ...fieldsOf("report_cook", "body") }),
  routes: ["report_cook"],
  run: (args, { answer }) => answer("report_cook", args),
};

const ownerOnly = "Only sudo.food's owner can do this.";

// A field sent for another choice of the job: named with the choices that take it.
function strayField(args: Args, choice: string, chosen: string, fields: Record<string, string[]>): Answer | undefined {
  const stray = Object.keys(args).find((key) => args[key] !== undefined && Object.values(fields).some((taken) => taken.includes(key)) && !fields[chosen]!.includes(key));
  if (stray === undefined) return undefined;
  return refused(`${stray} is for ${choice} ${either(Object.keys(fields).filter((other) => fields[other]!.includes(stray)))}.`);
}

const queues = { drafts: "list_drafts", reports: "list_reports", activity: "list_activity" } as const;
type Queue = keyof typeof queues;
const queueQuery = fieldsOf("list_drafts", "query");

const reviewQueue: Job = {
  name: "review_queue",
  title: "Review the owner's queue",
  description:
    "Lists what waits for the owner, by kind. drafts: the recipes, techniques and equipment cooks sent, oldest first, each with its kind, id, version, " +
    "and sha256, which decide_draft takes. reports: the reported cooks, newest first, each with the reason and whether the cook is hidden; " +
    "act on one with moderate or remove_cook. activity: who called which tool, newest first, how it went and how long it took; it holds no arguments, tokens or emails. " +
    `Example: { kind: "drafts", filter: "kind:recipe" }. ${ownerOnly}`,
  effect: "read",
  idempotent: true,
  access: "owner",
  input: strictInput("review_queue", {
    kind: z.enum(Object.keys(queues) as Queue[], { error: `kind is one of: ${Object.keys(queues).join(", ")}.` }).openapi({ description: "What to list." }),
    filter: queueQuery.filter!.openapi({
      description:
        "A Lucene filter. drafts on kind, id, version, title, sha256, created_at; reports on id, cook_id, reason, handle, status, hidden, created_at; " +
        "activity on id, handle, tool, outcome, at.",
    }),
    sort: queueQuery.sort!.openapi({ description: "Fields to sort by, comma-separated; a leading - sorts descending. drafts by version, title, created_at; reports by created_at; activity by at." }),
    limit: queueQuery.limit!,
    next: queueQuery.next!,
  }),
  routes: Object.values(queues),
  run: (args, { answer }) => {
    const { kind, ...query } = args as Args & { kind: Queue };
    return answer(queues[kind], query);
  },
};

const decisions = { publish: "publish_draft", reject: "reject_draft", credit: "credit_recipe" } as const;
type Decision = keyof typeof decisions;
const decisionFields: Record<Decision, string[]> = { publish: ["kind", "version", "sha256"], reject: ["kind", "version"], credit: ["confirm"] };
const draftFields = fieldsOf("publish_draft", "body");

const decideDraft: Job = {
  name: "decide_draft",
  title: "Decide on a draft",
  description:
    "The owner's decision on a draft from review_queue. publish puts it live, when its content still has the sha256 review_queue gave: send kind, id, version and sha256. The answer gives its id. " +
    "reject rejects it, with kind, id and version: a recipe never published goes with it; a published recipe keeps its published versions. " +
    "credit makes the owner the author of a library recipe (id is the recipe's id), or of one the owner wrote that does not yet read as theirs; it asks first: " +
    "a client that shows forms asks the owner; without forms the answer says what would change, then call again with confirm: true. " +
    `Example: { decision: "publish", kind: "recipe", id: "<draft id>", version: 1, sha256: "<sha256>" }. ${ownerOnly}`,
  effect: "write",
  idempotent: false,
  access: "owner",
  input: strictInput("decide_draft", {
    decision: z.enum(Object.keys(decisions) as Decision[], { error: `decision is one of: ${Object.keys(decisions).join(", ")}.` }).openapi({ description: "What to do with the draft." }),
    id: z.string().openapi({ description: "The draft's id, as review_queue gives it; for credit, the recipe's id." }),
    kind: draftFields.kind!.optional(),
    version: draftFields.version!.optional().openapi({ description: "The draft's version, as review_queue gives it: null for a technique or equipment." }),
    sha256: draftFields.sha256!.optional().openapi({ description: "The draft's sha256, as review_queue gives it." }),
    confirm: fieldsOf("credit_recipe", "body").confirm!,
  }),
  routes: Object.values(decisions),
  run: async (args, { answer }) => {
    const { decision, ...fields } = args as Args & { decision: Decision };
    return strayField(fields, "decision", decision, decisionFields) ?? answer(decisions[decision], fields);
  },
};

const moderations = { hide: "hide_cook", take_down: "take_down_recipe", restore: "restore_recipe" } as const;
type Moderation = keyof typeof moderations;

const moderate: Job = {
  name: "moderate",
  title: "Hide a cook, or take a recipe down",
  description:
    "The owner moderates. hide hides any cook from everyone but its cook, at once (id is the cook's id). take_down takes a live recipe down: nobody but its author sees it then, " +
    "it leaves every list, search and page, and its 👍 stop counting. restore puts a taken-down recipe back live. take_down and restore ask first: a client that shows forms asks the owner; " +
    `without forms the answer says what would change, then call again with confirm: true. Example: { action: "take_down", id: "<recipe id>" }. ${ownerOnly}`,
  effect: "write",
  idempotent: false,
  access: "owner",
  input: strictInput("moderate", {
    action: z.enum(Object.keys(moderations) as Moderation[], { error: `action is one of: ${Object.keys(moderations).join(", ")}.` }).openapi({ description: "What to do." }),
    id: z.string().openapi({ description: "For hide, the cook's id, a UUID; for take_down and restore, the recipe's id." }),
    confirm: fieldsOf("take_down_recipe", "body").confirm!,
  }),
  routes: Object.values(moderations),
  run: async (args, { answer }) => {
    const { action, ...fields } = args as Args & { action: Moderation };
    return strayField(fields, "action", action, { hide: [], take_down: ["confirm"], restore: ["confirm"] }) ?? answer(moderations[action], fields);
  },
};

const removeCook: Job = {
  name: "remove_cook",
  title: "Remove a cook",
  description:
    "The owner removes any cook, with its observations; its reports stay. It cannot be undone: ask the owner first. A cook deletes their own cook with delete. " +
    `Example: { id: "<cook id>" }. ${ownerOnly}`,
  effect: "destroy",
  idempotent: true,
  access: "owner",
  input: strictInput("remove_cook", fieldsOf("remove_cook", "params")),
  routes: ["remove_cook"],
  run: (args, { answer }) => answer("remove_cook", args),
};

const grants = {
  limitless: { add: "add_exemption", remove: "remove_exemption" },
  pool_pass: { add: "add_pool_pass", remove: "remove_pool_pass" },
} as const;
type Grant = keyof typeof grants;
type GrantAction = keyof (typeof grants)[Grant];

const setGrant: Job = {
  name: "set_grant",
  title: "Give or take back a grant",
  description:
    "The owner gives an account a grant (action add) or takes it back (remove). limitless: the account skips its own daily and hourly caps and the per-minute limits; " +
    "the pools for everyone and the storage ceiling still apply. Taking it back takes the pool pass too. pool_pass: a limitless account also skips the daily pools for everyone; " +
    "only the storage ceiling still applies. It asks first: a client that shows forms asks the owner; without forms the answer says what would change, then call again with confirm: true. " +
    `Example: { grant: "limitless", action: "add", account_id: "<account id>" }. ${ownerOnly}`,
  effect: "write",
  idempotent: false,
  access: "owner",
  input: strictInput("set_grant", {
    grant: z.enum(Object.keys(grants) as Grant[], { error: `grant is one of: ${Object.keys(grants).join(", ")}.` }).openapi({ description: "Which grant." }),
    action: z.enum(["add", "remove"], { error: "action is add or remove." }).openapi({ description: "add gives the grant; remove takes it back." }),
    account_id: z.uuid({ error: "account_id is the account's id, a UUID: the person's get_me gives it." }).openapi({ description: "The account's id: the person's get_me gives it." }),
    confirm: fieldsOf("add_exemption", "body").confirm!,
  }),
  routes: Object.values(grants).flatMap((routes) => Object.values(routes)),
  run: (args, { answer }) => {
    const { grant, action, ...fields } = args as Args & { grant: Grant; action: GrantAction };
    return answer(grants[grant][action], fields);
  },
};

export const jobs: Job[] = [
  getMe,
  findRecipes,
  getRecipe,
  lookUp,
  findCooks,
  getCook,
  saveKitchen,
  startCook,
  recordStep,
  changeIngredient,
  finishCook,
  addPhoto,
  saveCookAsRecipe,
  saveRecipe,
  publishRecipe,
  saveTechnique,
  reportCook,
  deleteJob,
  reviewQueue,
  decideDraft,
  moderate,
  removeCook,
  setGrant,
];
