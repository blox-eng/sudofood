import type { Version } from "../../src/domain/version.ts";

const tartare: Version = {
  title: "Beef tartare on toast",
  base_servings: 2,
  main: "beef",
  level: "easy",
  total_minutes: 70,
  verify_fields: ["/ingredients/0/grams"],
  ingredients: [
    { id: "beef", name: "beef fillet", tags: ["beef"], grams: 300, part: "tartare", role: "main" },
    { id: "shallot", name: "shallot", tags: ["shallot"], grams: 40, part: "tartare", role: "seasoning" },
    { id: "bread", name: "bread", tags: ["bread"], grams: 120, part: "toast", role: "structure" },
  ],
  steps: [
    { label: "Dress the meat", text: "Cut it small and stir in the shallot.", technique: "mix", equipment_ids: ["bowl"], ingredient_ids: ["beef", "shallot"] },
    { label: "Toast the bread", text: "Toast the slices until golden.", technique: "bake", parameters: { oven_c: 200 }, equipment_ids: ["oven"], ingredient_ids: ["bread"], minutes: 6 },
    { label: "Serve", text: "Pile it on the toast.", technique: "plate", equipment_ids: [], ingredient_ids: [] },
  ],
};

// A raw dish for 2 with a later step that heats something else. Each call is a fresh copy.
export const beefTartare = (): Version => structuredClone(tartare);
