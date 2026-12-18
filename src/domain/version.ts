import { type Schema, Validator } from "@cfworker/json-schema";

// The JSON Schemas of the catalog: a recipe version body, a technique, a piece of equipment, a
// capability and an ingredient. The database checks only the keys it reads; these check the rest.

const slug: Schema = { type: "string", pattern: "^[a-z0-9]+(-[a-z0-9]+)*$", maxLength: 63 };
const slugs: Schema = { type: "array", items: slug, maxItems: 50, uniqueItems: true };
// Names, labels and titles land in headings; markup has no place in them.
const plain: Schema = { type: "string", minLength: 1, maxLength: 200, pattern: "^[^<>]*$" };
const text: Schema = { type: "string", minLength: 1, maxLength: 4000 };
const minutes: Schema = { type: "integer", minimum: 1 };
// Ids of rows in public.links (0029), which only the server writes.
const linkIds: Schema = { type: "array", items: { type: "string", format: "uuid" }, maxItems: 10, uniqueItems: true };
const tags: Schema = { type: "array", items: plain, maxItems: 20 };

const parameterValue: Schema = { type: ["number", "string"] };

export const versionSchema: Schema = {
  type: "object",
  additionalProperties: false,
  required: ["title", "base_servings", "main", "level", "total_minutes", "verify_fields", "ingredients", "steps"],
  properties: {
    title: plain,
    base_servings: { type: "integer", minimum: 1, maximum: 999 },
    // The id of the recipe's one main ingredient.
    main: slug,
    level: { enum: ["easy", "medium", "hard"] },
    total_minutes: minutes,
    active_minutes: minutes,
    note: text,
    // JSON pointers into this body to the figures nobody has cooked and checked yet.
    verify_fields: { type: "array", items: { type: "string", pattern: "^(/[a-z0-9_]+)+$" }, uniqueItems: true },
    ingredients: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "name", "tags", "part", "role"],
        properties: {
          id: slug,
          name: plain,
          tags,
          grams: { type: "number", exclusiveMinimum: 0 },
          link_ids: linkIds,
          // The group of the ingredient in the recipe, such as "sauce".
          part: plain,
          role: {
            enum: ["main", "side", "fat", "acid", "structure", "seasoning", "aromatic", "liquid", "coating", "garnish", "tenderizer"],
          },
          // A grade on the scale of the catalog ingredient named in `tags`.
          min_grade: plain,
          swaps: {
            type: "array",
            maxItems: 10,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id", "name"],
              properties: {
                id: slug,
                name: plain,
                // The catalog kind it is, as a line's tags name it, and its grade on that kind's scale.
                tags,
                grade: plain,
                grams: { type: "number", exclusiveMinimum: 0 },
                note: text,
                link_ids: linkIds,
              },
            },
          },
        },
      },
    },
    steps: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["label", "text", "technique", "equipment_ids", "ingredient_ids"],
        properties: {
          part: plain,
          label: plain,
          text,
          technique: slug,
          parameters: { type: "object", additionalProperties: parameterValue, maxProperties: 20 },
          // The recipe's own equipment for this step.
          equipment_ids: slugs,
          // The ingredients this step heats.
          ingredient_ids: slugs,
          // The photos of how this step should look: files the author uploaded, or the recipe's own.
          attachment_ids: { type: "array", items: { type: "string", format: "uuid" }, maxItems: 10 },
          // The core temperature and rest this step's food must reach.
          target: {
            type: "object",
            additionalProperties: false,
            required: ["core_c", "rest_minutes"],
            properties: {
              core_c: { type: "number", minimum: 0, maximum: 300 },
              rest_minutes: { type: "integer", minimum: 0 },
              // Said when the target is under the standard, such as "eggs set at about 65 °C".
              note: plain,
            },
          },
          minutes,
          wait_hours: {
            type: "object",
            additionalProperties: false,
            required: ["min", "max"],
            properties: { min: { type: "number", exclusiveMinimum: 0 }, max: { type: "number", exclusiveMinimum: 0 } },
          },
          done_when: text,
          checkpoint: {
            type: "object",
            additionalProperties: false,
            required: ["question", "answers", "fix"],
            properties: {
              question: text,
              answers: { type: "array", items: { enum: ["yes", "partly", "no"] }, minItems: 2, uniqueItems: true, contains: { const: "yes" } },
              fix: text,
            },
          },
        },
      },
    },
  },
};

export const techniqueSchema: Schema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "principle", "parameters", "needs", "heats", "failure_modes", "grade_hints", "verify"],
  properties: {
    id: slug,
    name: plain,
    // Why it works, in our own words.
    principle: text,
    // What a step may set: a number in a unit, with its usual range, or one of a few values.
    parameters: {
      type: "object",
      maxProperties: 20,
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        required: ["description"],
        properties: {
          description: text,
          unit: { enum: ["°C", "min", "h", "%", "g", "ml", "bar"] },
          min: { type: "number" },
          max: { type: "number" },
          values: { type: "array", items: plain, minItems: 2, uniqueItems: true },
        },
      },
    },
    // The capabilities the equipment of a step must have.
    needs: slugs,
    // Whether its steps heat food, so each lists the ingredients it heats.
    heats: { type: "boolean" },
    failure_modes: {
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "symptoms", "cause", "fix"],
        properties: {
          id: slug,
          symptoms: { type: "array", items: plain, minItems: 1, maxItems: 20 },
          cause: text,
          fix: text,
        },
      },
    },
    // Ingredient id -> the note a cook gets when their pantry grade is below the recipe's min_grade.
    grade_hints: { type: "object", additionalProperties: text, maxProperties: 50 },
    verify: { type: "boolean" },
  },
};

export const equipmentSchema: Schema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "capability_ids", "basic", "verify"],
  // basic: every kitchen has it, so a kitchen holds it without listing it.
  properties: { id: slug, name: plain, capability_ids: slugs, basic: { type: "boolean" }, verify: { type: "boolean" } },
};

export const capabilitySchema: Schema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "ask", "verify"],
  properties: {
    id: slug,
    name: plain,
    // What the cook says they lack, such as "a meat thermometer".
    ask: plain,
    verify: { type: "boolean" },
  },
};

export const ingredientSchema: Schema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "tags", "grade_scale"],
  properties: {
    id: slug,
    name: plain,
    tags: { type: "array", items: plain, maxItems: 20 },
    // Grades from lowest to highest.
    grade_scale: { type: "array", items: plain, uniqueItems: true, maxItems: 20 },
  },
};

// Each problem as "<pointer>: <message>"; empty when the value passes.
export function problems(schema: Schema, value: unknown): string[] {
  const result = new Validator(schema, "2020-12", false).validate(value);
  return result.errors.map((error) => `${error.instanceLocation.replace(/^#/, "") || "/"}: ${error.error}`);
}

// A version body the schema refuses: one written past the API, or published before publish checked
// it. It refuses its own recipe, and never breaks another's.
export class MalformedRecipe extends Error {}

export function wellFormed(version: unknown): asserts version is Version {
  const found = problems(versionSchema, version);
  if (found.length > 0) throw new MalformedRecipe(`The recipe is not valid: ${found.slice(0, 3).join("; ")}.`);
}

export type Target = { core_c: number; rest_minutes: number; note?: string };

// A swap on a recipe line. Not fit.ts's Swap, which is a change of a step's equipment.
export type RecipeSwap = { id: string; name: string; tags?: string[]; grade?: string; grams?: number; note?: string; link_ids?: string[] };

export type Version = {
  title: string;
  base_servings: number;
  main: string;
  level: "easy" | "medium" | "hard";
  total_minutes: number;
  active_minutes?: number;
  note?: string;
  verify_fields: string[];
  ingredients: {
    id: string;
    name: string;
    tags: string[];
    grams?: number;
    part: string;
    role: string;
    min_grade?: string;
    link_ids?: string[];
    swaps?: RecipeSwap[];
  }[];
  steps: {
    part?: string;
    label: string;
    text: string;
    technique: string;
    parameters?: Record<string, number | string>;
    attachment_ids?: string[];
    equipment_ids: string[];
    ingredient_ids: string[];
    target?: Target;
    minutes?: number;
    wait_hours?: { min: number; max: number };
    done_when?: string;
    checkpoint?: { question: string; answers: ("yes" | "partly" | "no")[]; fix: string };
  }[];
};

export type Technique = {
  id: string;
  name: string;
  principle: string;
  parameters: Record<string, { description: string; unit?: "°C" | "min" | "h" | "%" | "g" | "ml" | "bar"; min?: number; max?: number; values?: string[] }>;
  needs: string[];
  heats: boolean;
  failure_modes: { id: string; symptoms: string[]; cause: string; fix: string }[];
  grade_hints: Record<string, string>;
  verify: boolean;
};

export type Equipment = { id: string; name: string; capability_ids: string[]; basic: boolean; verify: boolean };
export type Capability = { id: string; name: string; ask: string; verify: boolean };
export type Ingredient = { id: string; name: string; tags: string[]; grade_scale: string[] };

export function parameterRangeProblems(technique: Pick<Technique, "parameters">): string[] {
  return Object.entries(technique.parameters).flatMap(([name, { min, max }]) =>
    min !== undefined && max !== undefined && min > max ? [`/parameters/${name}: min ${min} is above max ${max}`] : [],
  );
}

// A swap's grade must be on the scale of the catalog kind its tags name.
export function swapGradeProblems(version: Version, ingredients: Ingredient[]): string[] {
  return version.ingredients.flatMap((line, i) =>
    (line.swaps ?? []).flatMap((swap, j) => {
      if (swap.grade === undefined) return [];
      const at = `/ingredients/${i}/swaps/${j}/grade`;
      const kind = ingredients.find((one) => (swap.tags ?? []).includes(one.id));
      if (kind === undefined) return [`${at}: a grade needs tags that name a catalog ingredient`];
      if (kind.grade_scale.includes(swap.grade)) return [];
      return [`${at}: '${swap.grade}' is not on ${kind.id}'s scale (${kind.grade_scale.join(", ")})`];
    }),
  );
}
