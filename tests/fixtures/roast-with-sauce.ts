import type { Version } from "../../src/domain/version.ts";

const roast: Version = {
  title: "Roast chicken with garlic oil",
  base_servings: 2,
  main: "chicken",
  level: "easy",
  total_minutes: 60,
  verify_fields: ["/ingredients/0/grams"],
  ingredients: [
    { id: "chicken", name: "chicken legs", tags: ["chicken"], grams: 600, part: "roast", role: "main" },
    { id: "olive-oil", name: "olive oil", tags: ["oil"], grams: 60, part: "sauce", role: "fat" },
    { id: "garlic", name: "garlic", tags: ["garlic"], grams: 10, part: "sauce", role: "aromatic" },
    { id: "pepper", name: "pepper, to taste", tags: ["pepper"], part: "roast", role: "seasoning" },
  ],
  steps: [
    { label: "Make the sauce", text: "Whisk half the oil with half the garlic. It goes on the plate cold.", technique: "mix", equipment_ids: ["bowl"], ingredient_ids: ["olive-oil", "garlic"] },
    {
      label: "Roast the chicken",
      text: "Rub it with the rest of the oil and garlic, then roast.",
      technique: "bake",
      parameters: { oven_c: 200 },
      equipment_ids: ["oven", "meat-thermometer"],
      ingredient_ids: ["chicken", "olive-oil", "garlic", "pepper"],
      target: { core_c: 74, rest_minutes: 5 },
      minutes: 45,
    },
    { label: "Serve", text: "Spoon the cold sauce beside it.", technique: "plate", equipment_ids: [], ingredient_ids: [] },
  ],
};

// A roast for 2 whose cold sauce shares its oil and garlic. Each call is a fresh copy.
export const roastWithSauce = (): Version => structuredClone(roast);
