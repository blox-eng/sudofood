import type { FieldList } from "./field-types.ts";

// The recipe list's fields, apart from routes/recipes.ts so the browser bundle can read them without hono or zod.
export const recipes: FieldList = {
  noun: "recipes",
  search: "search",
  fields: {
    id: { column: "id", type: "enum" },
    title: { column: "title", type: "text", sort: true },
    status: { column: "status", type: "enum" },
    level: { column: "level", type: "enum" },
    main: { column: "main", type: "enum" },
    total_minutes: { column: "total_minutes", type: "integer", sort: true },
    version: { column: "version", type: "integer" },
    "ingredients.tags": { column: "ingredient_tags", type: "array" },
    based_on: { column: "based_on_uuid", type: "uuid" },
    technique_ids: { column: "technique_ids", type: "array" },
    equipment_ids: { column: "equipment_ids", type: "array" },
    photos: { column: "photos", type: "integer", sort: true },
    cooked: { column: "cooked", type: "integer", sort: true },
    created_at: { column: "created_at", type: "date", sort: true },
    updated_at: { column: "updated_at", type: "date", sort: true },
  },
};

// What each field of the recipe list holds, in one line.
export const meanings: Record<keyof typeof recipes.fields, string> = {
  id: "the recipe's id: carbonara, porchetta…",
  title: "words in the recipe's name",
  status: "published",
  level: "easy, medium or hard",
  main: "the main ingredient's id: pork-loin, salmon…",
  total_minutes: "minutes from the first step to the plate, waiting included",
  version: "the recipe's current version number",
  "ingredients.tags": "an ingredient's tag: egg, pork, pasta…",
  based_on: "the uuid of the recipe this one was made from",
  technique_ids: "sear, roast…",
  equipment_ids: "oven, frying-pan…",
  photos: "how many photos the recipe holds",
  cooked: "how many cooks finished it",
  created_at: "when the recipe was first written",
  updated_at: "when the recipe last changed",
};
