import type { Version } from "../../src/domain/version.ts";

const bread: Version = {
  title: "White sandwich bread",
  base_servings: 2,
  main: "flour",
  level: "easy",
  total_minutes: 180,
  verify_fields: ["/ingredients/2/grams", "/ingredients/3/grams", "/ingredients/4/grams", "/steps/5/minutes"],
  ingredients: [
    { id: "flour", name: "flour", tags: ["flour"], grams: 500, part: "dough", role: "main" },
    { id: "milk", name: "milk", tags: ["milk"], grams: 300, part: "dough", role: "liquid" },
    {
      id: "sugar",
      name: "sugar",
      tags: ["sugar"],
      grams: 60,
      part: "dough",
      role: "seasoning",
      swaps: [{ id: "maple-syrup", name: "maple syrup", tags: ["syrup"], grams: 50 }],
    },
    { id: "butter", name: "butter", tags: ["butter"], grams: 40, part: "dough", role: "fat" },
    { id: "yeast", name: "yeast", tags: ["yeast"], grams: 7, part: "dough", role: "structure" },
  ],
  steps: [
    { label: "Bring the dough together", text: "Stir everything but the fat into a rough dough.", technique: "mix", equipment_ids: ["bowl"], ingredient_ids: ["flour", "milk", "sugar", "yeast"] },
    { label: "Knead the dough", text: "Work in the butter, then knead until smooth. Leave it to double.", technique: "knead", equipment_ids: ["bowl"], ingredient_ids: ["butter"], minutes: 8 },
    { label: "Shape the loaf", text: "Roll it up tight and set it seam down in the pan.", technique: "shape", equipment_ids: [], ingredient_ids: [] },
    { label: "Let the loaf rise", text: "Cover it until it stands just above the rim.", technique: "proof", equipment_ids: ["towel"], ingredient_ids: [], minutes: 60 },
    { label: "Brush the top", text: "Brush the loaf with soft butter.", technique: "mix", equipment_ids: [], ingredient_ids: ["butter"] },
    {
      label: "Bake the loaf",
      text: "Bake until deep golden.",
      technique: "bake",
      parameters: { oven_c: 175, core_c: 88 },
      equipment_ids: ["oven"],
      ingredient_ids: ["flour", "milk", "sugar", "butter", "yeast"],
      minutes: 35,
    },
    { label: "Cool the loaf", text: "Turn it out and let it cool.", technique: "rest", equipment_ids: ["wire-rack"], ingredient_ids: [], minutes: 60 },
    { label: "Slice", text: "Cut it with a long knife.", technique: "cut", equipment_ids: ["knife"], ingredient_ids: [] },
  ],
};

// A white sandwich bread for 2: a recipe a cook changes while cooking. Each call is a fresh copy.
export const sandwichBread = (): Version => structuredClone(bread);
