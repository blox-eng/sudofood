import { z } from "zod";

const slug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "must be lowercase words joined by '-'");
const text = z.string().min(1);
// Names, labels and the title land in page titles and headings; markup has no place in them.
const plain = text.regex(/^[^<>]*$/, "must not contain < or >");
const minutes = z.number().int().positive();

function shape<Published extends boolean>(published: Published) {
  // Typed per status, so a draft's ingredients and swaps have an optional `grams` key.
  const grams = (published ? z.number().positive() : z.number().positive().optional()) as Published extends true
    ? z.ZodNumber
    : z.ZodOptional<z.ZodNumber>;

  const swap = z.strictObject({
    id: slug,
    name: plain,
    grams,
    note: text.optional(),
    verify: z.boolean().default(true),
  });

  const ingredient = z.strictObject({
    id: slug,
    name: plain,
    tags: z.array(plain).default([]),
    grams,
    part: plain,
    swaps: z.array(swap).default([]),
    verify: z.boolean().default(true),
  });

  const equipment = z.strictObject({
    id: slug,
    name: plain,
    icon: plain,
    verify: z.boolean().default(true),
  });

  const step = z.strictObject({
    group: z.enum(["preparation", "integration"]),
    part: plain.optional(),
    label: plain,
    text,
    uses: z.array(slug).default([]),
    heat_c: z.number().optional(),
    minutes: minutes.optional(),
    done_when: text.optional(),
    checkpoint: z
      .strictObject({
        question: text,
        answers: z
          .array(z.enum(["yes", "partly", "no"]))
          .min(2)
          .superRefine((answers, ctx) => {
            if (!answers.includes("yes")) ctx.addIssue({ code: "custom", message: "must include 'yes'" });
            for (const answer of new Set(answers.filter((a, i) => answers.indexOf(a) !== i))) {
              ctx.addIssue({ code: "custom", message: `has '${answer}' twice` });
            }
          }),
        fix: text,
      })
      .optional(),
    wait_hours: z
      .strictObject({ min: z.number().positive(), max: z.number().positive() })
      .refine((wait) => wait.min <= wait.max, "min must not be more than max")
      .optional(),
    photo: text.optional(),
    verify: z.boolean().default(true),
  });

  const failureMode = z.strictObject({
    symptoms: z.array(text).min(1),
    step: z.number().int().positive(),
    cause: text,
    fix: text,
    verify: z.boolean().default(true),
  });

  return z.strictObject({
    id: slug,
    title: plain,
    status: z.literal((published ? "published" : "draft") as Published extends true ? "published" : "draft"),
    base_servings: z.number().int().positive(),
    main: slug,
    level: z.enum(["easy", "medium", "hard"]),
    total_minutes: minutes,
    active_minutes: minutes,
    cover: text.optional(),
    verify_fields: z.array(z.enum(["base_servings", "main", "level", "times"])).default([]),
    ingredients: z.array(ingredient).min(1),
    equipment: z.array(equipment).default([]),
    steps: published ? z.array(step).min(1) : z.array(step).default([]),
    failure_modes: z.array(failureMode).default([]),
  });
}

const recipeSchema = z
  .discriminatedUnion("status", [shape(true), shape(false)])
  .superRefine((recipe, ctx) => {
    if (recipe.active_minutes > recipe.total_minutes) {
      ctx.addIssue({ code: "custom", path: ["active_minutes"], message: "must not be more than total_minutes" });
    }
    const unique = (items: { id: string }[], path: PropertyKey[]) => {
      const seen = new Set<string>();
      items.forEach((item, i) => {
        if (seen.has(item.id)) {
          ctx.addIssue({ code: "custom", path: [...path, i, "id"], message: `'${item.id}' is used twice` });
        }
        seen.add(item.id);
      });
    };
    unique(recipe.ingredients, ["ingredients"]);
    recipe.ingredients.forEach((ingredient, i) => unique(ingredient.swaps, ["ingredients", i, "swaps"]));
    unique(recipe.equipment, ["equipment"]);
    const ingredients = new Set(recipe.ingredients.map((ingredient) => ingredient.id));
    if (!ingredients.has(recipe.main)) {
      ctx.addIssue({ code: "custom", path: ["main"], message: `'${recipe.main}' is not an ingredient` });
    }
    recipe.steps.forEach((step, i) => {
      for (const id of step.uses) {
        if (!ingredients.has(id)) {
          ctx.addIssue({ code: "custom", path: ["steps", i, "uses"], message: `'${id}' is not an ingredient` });
        }
      }
    });
    recipe.failure_modes.forEach((mode, i) => {
      if (mode.step > recipe.steps.length) {
        ctx.addIssue({ code: "custom", path: ["failure_modes", i, "step"], message: `${mode.step} is not a step` });
      }
    });
  });

export type Recipe = z.output<typeof recipeSchema>;

export type ParseResult = { ok: true; recipe: Recipe } | { ok: false; errors: string[] };

function validate(input: unknown): ParseResult {
  const result = recipeSchema.safeParse(input);
  if (!result.success) return { ok: false, errors: result.error.issues.map((issue) => describe(issue, input)) };
  return { ok: true, recipe: result.data };
}

export function parseRecipe(name: string, input: unknown): ParseResult {
  const result = validate(input);
  if (!result.ok) return { ok: false, errors: result.errors.map((error) => `${name}: ${error}`) };
  if (result.recipe.id !== name) {
    return { ok: false, errors: [`${name}: id '${result.recipe.id}' does not match the file name`] };
  }
  return result;
}

const allFields: Recipe["verify_fields"] = ["base_servings", "main", "level", "times"];

// A stranger's recipe, as the owner would publish it: status published, and every figure and field
// marked to verify, whatever the stranger said, because nobody has checked them yet.
export function parseSuggestion(input: unknown): ParseResult {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return { ok: false, errors: ["recipe must be an object"] };
  const result = validate({ ...input, status: "published" });
  if (!result.ok) return result;
  const toVerify = <Item extends { verify: boolean }>(items: Item[]) => items.map((item) => ({ ...item, verify: true }));
  // Parsed with status "published", so it has the published shape.
  const recipe = result.recipe as Extract<Recipe, { status: "published" }>;
  return {
    ok: true,
    recipe: {
      ...recipe,
      verify_fields: allFields,
      ingredients: recipe.ingredients.map((ingredient) => ({ ...ingredient, verify: true, swaps: toVerify(ingredient.swaps) })),
      equipment: toVerify(recipe.equipment),
      steps: toVerify(recipe.steps),
      failure_modes: toVerify(recipe.failure_modes),
    },
  };
}

// The GitHub issue for a suggestion. The stranger's words stay inside the fenced JSON, where GitHub
// renders no markup and notifies no one; with every backtick escaped (\u0060, the same JSON), no
// text can close the fence. The title loses its @ and line breaks, so it mentions no one.
export function suggestionIssue(recipe: Recipe, handle: string): { title: string; body: string; labels: string[] } {
  const name = recipe.title.replace(/@/g, "").replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 120) || recipe.id;
  const json = JSON.stringify(recipe, null, 2).replace(/`/g, "\\u0060");
  return {
    title: `Recipe suggestion: ${name} from ${handle}`,
    body:
      "A cook suggested this recipe on sudo.food. Every figure is marked to verify.\n\n" +
      `To approve it, add it to main as recipes/${recipe.id}.json; to decline it, close this issue.\n\n` +
      "```json\n" +
      json +
      "\n```\n",
    labels: ["recipe-suggestion"],
  };
}

function describe(issue: z.core.$ZodIssue, input: unknown): string {
  const at = formatPath(issue.path);
  const subject = at === "" ? "recipe" : at;
  switch (issue.code) {
    case "invalid_type":
      return valueAt(input, issue.path) === undefined
        ? `${subject} is required`
        : `${subject} must be ${article(issue.expected)}`;
    case "invalid_value":
      return `${subject} must be one of ${issue.values.join(", ")}`;
    case "invalid_union":
      if (!("discriminator" in issue) || issue.discriminator !== "status") return `${subject} is not valid`;
      return valueAt(input, issue.path) === undefined
        ? `${subject} is required`
        : `${subject} must be one of published, draft`;
    case "unrecognized_keys":
      return `${subject} has an unknown field ${issue.keys.map((key) => `'${key}'`).join(", ")}`;
    case "too_small":
      return issue.origin === "array"
        ? `${subject} must have at least ${issue.minimum}`
        : `${subject} must be ${issue.inclusive ? "at least" : "more than"} ${issue.minimum}`;
    default:
      return `${subject} ${issue.message}`;
  }
}

function formatPath(path: PropertyKey[]): string {
  return path
    .map((key, i) => (typeof key === "number" ? `[${key}]` : i === 0 ? String(key) : `.${String(key)}`))
    .join("");
}

function valueAt(input: unknown, path: PropertyKey[]): unknown {
  let value = input;
  for (const key of path) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<PropertyKey, unknown>)[key];
  }
  return value;
}

function article(expected: string): string {
  return /^[aeiou]/.test(expected) ? `an ${expected}` : `a ${expected}`;
}
