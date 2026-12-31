import { Validator } from "@cfworker/json-schema";
import { describe, expect, it } from "vitest";
import { variationDiff } from "../src/api/variation-diff.ts";
import { type Version, versionSchema } from "../src/domain/version.ts";
import shortRibs from "./fixtures/takes/short-ribs.json";

const base = () => structuredClone(shortRibs.base) as Version;
const next = () => structuredClone(shortRibs.next) as Version;

const line = (id: string, name: string, tags: string[], grams = 10): Version["ingredients"][number] => ({
  id,
  name,
  tags,
  grams,
  part: "main",
  role: "seasoning",
});

const withStep = (body: Version, text: string): Version => ({
  ...body,
  steps: [{ label: "Finish", text, technique: "reduce", equipment_ids: [], ingredient_ids: [] }],
});

describe("variationDiff", () => {
  it("the fixture is a valid recipe body", () => {
    const validator = new Validator(versionSchema, "2020-12", false);
    expect(validator.validate(base()).errors).toEqual([]);
    expect(validator.validate(next()).errors).toEqual([]);
  });

  it("the short ribs: the glaze changed, step 4 still names the old one", () => {
    expect(variationDiff(base(), next())).toEqual({
      same: false,
      removed: ["Mirin", "Marsala", "Honey"],
      added: ["Oyster sauce", "Agave syrup"],
      reweighed: [{ name: "Beef short ribs", from: 400, to: 450 }],
      steps: [4],
      stale: [{ step: 4, names: ["mirin", "Marsala", "honey"] }],
    });
  });

  it("reweighed compares grams per serving, not grams", () => {
    const doubled = { ...base(), base_servings: 8, ingredients: base().ingredients.map((i) => ({ ...i, grams: (i.grams ?? 0) * 2 })) };
    expect(variationDiff(base(), doubled).reweighed).toEqual([]);
  });

  it('"no mirin here" is still flagged', () => {
    const before = withStep(base(), "Reduce the mirin.");
    const after = withStep(next(), "There is no mirin here.");
    expect(variationDiff(before, after).stale).toEqual([{ step: 1, names: ["mirin"] }]);
  });

  it("only the title differs: the same recipe", () => {
    expect(variationDiff(base(), { ...base(), title: "My short ribs" })).toEqual({
      same: true,
      removed: [],
      added: [],
      reweighed: [],
      steps: [],
      stale: [],
    });
  });

  it("names match by whole words of the name and the tags, case-insensitive", () => {
    const before = { ...base(), ingredients: [...base().ingredients, line("rice", "Rice", ["rice"]), line("wine", "Dry white wine", ["vino"])] };
    expect(variationDiff(before, withStep(next(), "Add the licorice.")).stale).toEqual([]);
    expect(variationDiff(before, withStep(next(), "Add the VINO.")).stale).toEqual([{ step: 1, names: ["VINO"] }]);
    expect(variationDiff(before, withStep(next(), "Add the dry white wine.")).stale).toEqual([{ step: 1, names: ["dry white wine"] }]);
  });

  it("a word a kept ingredient still has is not stale", () => {
    const before = { ...base(), ingredients: [...base().ingredients, line("egg-yolks", "Egg yolks", ["egg"]), line("egg", "Whole egg", ["egg"])] };
    const after = { ...next(), ingredients: [...next().ingredients, line("egg", "Whole egg", ["egg"])] };
    expect(variationDiff(before, withStep(after, "Beat the egg.")).stale).toEqual([]);
  });

  it("a kept ingredient whose name holds a gone one's is not stale", () => {
    const before = { ...base(), ingredients: [...base().ingredients, line("butter", "butter", ["butter"])] };
    const after = { ...next(), ingredients: [...next().ingredients, line("peanut-butter", "peanut butter", [])] };
    expect(variationDiff(before, withStep(after, "Stir. Add the peanut butter.")).stale).toEqual([]);
    expect(variationDiff(before, withStep(after, "Melt the butter. Add the peanut butter.")).stale).toEqual([{ step: 1, names: ["butter"] }]);
  });
});
