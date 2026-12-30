import { describe, expect, it } from "vitest";
import { changeKey, changesOf } from "../src/domain/changes.ts";
import type { Replacement } from "../src/domain/replace.ts";
import { type Cook, scaledIngredients } from "../src/domain/resolve.ts";
import { sandwichBread } from "./fixtures/bread.ts";

type Line = Cook["ingredients"][number];

const cookFor = (servings: number, marks: Record<string, Partial<Line>> = {}, added: Line[] = []): Cook => {
  const { base_servings: _, ...body } = sandwichBread();
  const lines: Line[] = scaledIngredients(sandwichBread(), servings).map((line) => ({ ...line, ...marks[line.id] }));
  return { ...body, servings, ingredients: [...lines, ...added], swaps: [], notes: [] };
};
const own = (name: string, grams: number): Replacement => ({ from: "own", id: name, name, tags: [], grams });
const amount = (id: string, grams: number): Replacement => ({ from: "amount", id, name: id, tags: [id], grams });
const honey = (grams: number, step?: number): Line => ({
  id: "added-honey",
  name: "honey",
  tags: [],
  grams,
  part: "added",
  role: "seasoning",
  added: { ...(step !== undefined && { step }) },
});

describe("changesOf", () => {
  it("a cook as written has no change", () => {
    expect(changesOf(cookFor(2))).toEqual([]);
    const cook = cookFor(6);
    cook.swaps = [{ step: 6, from: ["oven"], to: ["dutch-oven"], reason: "It bakes too." }];
    cook.steps[0] = { ...cook.steps[0]!, done: true } as Cook["steps"][number];
    expect(changesOf(cook)).toEqual([]);
  });

  it("names a swap, an amount, an added and a left-out ingredient", () => {
    const cook = cookFor(2, { milk: { replacement: own("kefir", 300) }, sugar: { replacement: amount("sugar", 40) }, butter: { left_out: true } }, [honey(10, 2)]);
    expect(changesOf(cook)).toEqual(["kefir for milk", "40 g sugar", "10 g honey added", "no butter"]);
  });

  it("names a line left out once, though it was swapped before", () => {
    expect(changesOf(cookFor(2, { milk: { replacement: own("kefir", 300), left_out: true } }))).toEqual(["no milk"]);
  });
});

describe("changeKey", () => {
  it("gives one key for the same changes at other servings", () => {
    const two = cookFor(2, { sugar: { replacement: amount("sugar", 40) }, butter: { left_out: true } }, [honey(10, 2)]);
    const four = cookFor(4, { sugar: { replacement: amount("sugar", 80) }, butter: { left_out: true } }, [honey(20, 2)]);
    expect(changeKey(four)).toBe(changeKey(two));
    const swapped = (name: string) => changeKey(cookFor(2, { milk: { replacement: own(name, 300) } }));
    expect(swapped("kefir")).not.toBe(swapped("yoghurt"));
  });

  it("tells apart another step, another amount, and two own names that share an id", () => {
    expect(changeKey(cookFor(2, {}, [honey(10, 2)]))).not.toBe(changeKey(cookFor(2, {}, [honey(10, 5)])));
    expect(changeKey(cookFor(2, {}, [honey(10, 2)]))).not.toBe(changeKey(cookFor(2, {}, [honey(20, 2)])));
    // A name with no Latin letter gets the id "own".
    const named = (name: string) => changeKey(cookFor(2, { milk: { replacement: { ...own(name, 300), id: "own" } } }));
    expect(named("кефир")).not.toBe(named("мляко"));
  });
});
