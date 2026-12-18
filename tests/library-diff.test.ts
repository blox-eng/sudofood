import { describe, expect, it } from "vitest";
import type { Catalog } from "../src/domain/fit.ts";
import type { Technique, Version } from "../src/domain/version.ts";
import { fitTable, libraryDiff } from "../scripts/library-diff.ts";

const technique = (id: string, needs: string[]): Technique => ({
  id,
  name: id,
  principle: "Heat does the work.",
  parameters: {},
  needs,
  heats: true,
  failure_modes: [],
  grade_hints: {},
  verify: true,
});

const catalog = (sousVideNeeds: string[], recipes: Catalog["recipes"] = []): Catalog => ({
  recipes,
  techniques: [technique("sear", []), technique("sous-vide", sousVideNeeds)],
  equipment: [
    { id: "pot", name: "Pot", capability_ids: [], basic: true, verify: true },
    { id: "frying-pan", name: "Frying pan", capability_ids: [], basic: false, verify: true },
    { id: "immersion-circulator", name: "Immersion circulator", capability_ids: ["water-bath"], basic: false, verify: true },
  ],
  capabilities: [{ id: "water-bath", name: "Holds a water bath", ask: "an immersion circulator", verify: true }],
  ingredients: [],
});

const recipe = (id: string, technique: string): Catalog["recipes"][number] => ({
  id,
  status: "published",
  body: {
    title: id,
    level: "easy",
    main: "beef",
    base_servings: 2,
    total_minutes: 10,
    active_minutes: 10,
    ingredients: [],
    steps: [{ part: "main", text: "Cook it.", label: "Cook", minutes: 10, done_when: "It is done.", technique, parameters: {}, equipment_ids: [], ingredient_ids: [] }],
  } as unknown as Version,
});

const withLiveFields = (before: Catalog): Catalog => ({
  ...before,
  techniques: before.techniques.map((t) => ({ ...t, uuid: "u", status: "published", created_at: "then", updated_at: "then", attachment_ids: [] })) as Technique[],
});

describe("the live rows a library change touches", () => {
  it("a live row that the library changes is listed", () => {
    expect(libraryDiff(withLiveFields(catalog([])), catalog(["water-bath"]))).toEqual(["techniques sous-vide: needs"]);
  });

  it("an unchanged row is not listed, and live-only fields are ignored", () => {
    expect(libraryDiff(withLiveFields(catalog([])), catalog([]))).toEqual([]);
  });

  it("a library row that is not live is new, and a live row not in the library is live only", () => {
    const live = catalog([]);
    const library = { ...catalog([]), techniques: [technique("sear", []), technique("braise", [])] };
    expect(libraryDiff(live, library)).toEqual(["techniques braise: new", "techniques sous-vide: live only, unchanged"]);
  });
});

describe("the fit table", () => {
  const recipes = [recipe("steak", "sear"), recipe("water-bath-beef", "sous-vide")];
  const table = fitTable(recipes, catalog([], recipes), catalog(["water-bath"], recipes));
  const row = (id: string) => table.split("\n").find((line) => line.startsWith(`| ${id} `))!;

  it("names the four kitchens", () => {
    expect(table.split("\n")[0]).toBe("| recipe | basic only | plus frying-pan | plus oven and meat-thermometer | all equipment |");
  });

  it("shows a sous-vide recipe moving from fits to missing for basic equipment only", () => {
    expect(row("water-bath-beef")).toBe("| water-bath-beef | fits → missing | fits → missing | fits → missing | fits → swaps |");
  });

  it("shows a recipe with only sear unchanged", () => {
    expect(row("steak")).toBe("| steak | fits | fits | fits | fits |");
  });
});
