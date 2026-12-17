import { describe, expect, test } from "vitest";
import { type IndexRow, suggest, unfinished, wordAt } from "../site/suggest.ts";

const row = (id: string, title: string, level: string, main: string, total_minutes: number, techniques: string[], equipment: string[], tags: string[]): IndexRow => ({
  id,
  title,
  level,
  main,
  total_minutes,
  technique_ids: techniques,
  equipment_ids: equipment,
  tags,
  photos: 0,
  cooked: 0,
  created_at: "2026-12-01T00:00:00Z",
});

// The 5 library recipes the test database seeds.
const index: IndexRow[] = [
  row("calamari", "Crispy Calamari and Potato Chips", "easy", "calamari", 280, ["cut", "soak", "deep-fry", "mix"], ["knife", "bowl", "oven"], ["calamari", "seafood", "potato"]),
  row("carbonara", "Tagliatelle Carbonara with Beef Sirloin and Asparagus", "medium", "tagliatelle", 35, ["cut", "pan-fry", "sear", "boil"], ["knife", "cast-iron-pan", "pot"], ["pasta", "beef", "egg", "baking powder"]),
  row("doner", "Homemade Doner", "easy", "lamb", 1460, ["mix", "shape", "sear", "pan-fry"], ["bowl", "freezer", "cast-iron-pan"], ["lamb", "beef", "yogurt"]),
  row("porchetta", "Crispy Porchetta", "medium", "pork-loin", 3030, ["dry-salt", "roast", "crackle"], ["wire-rack", "meat-thermometer"], ["pork", "potato"]),
  row("salmon", "Grilled Salmon with Black Rice and Parsnip Puree", "easy", "salmon", 55, ["grill", "boil", "mash"], ["pot", "grill"], ["salmon", "fish", "rice"]),
];

describe("wordAt", () => {
  test("is the word the cursor touches", () => {
    expect(wordAt("level:easy OR main:", 19)).toMatchObject({ text: "main:", start: 14, end: 19 });
    expect(wordAt("level:easy ", 11)).toMatchObject({ text: "", start: 11, end: 11 });
  });

  test("keeps a range together across its spaces", () => {
    expect(wordAt("total_minutes:[* TO 45", 20)).toMatchObject({ text: "total_minutes:[* TO 45", start: 0 });
  });
});

describe("unfinished", () => {
  test("is a field with no value yet, an open range still being typed, or a trailing operator", () => {
    for (const text of ["main:", "level:easy OR main:", "-(main:", "total_minutes:[* TO 45", "total_minutes:[* TO 45 ", "total_minutes:[10 T", "photos:{", "level:easy AND", "level:easy OR ", "NOT"]) {
      expect(unfinished(text, text.length), text).toBe(true);
    }
  });

  test("is not a finished term, a closed range, or an open range with more after it", () => {
    for (const text of ["", "level:easy", "main:pork AND level:easy", "total_minutes:[* TO 45]", "total_minutes:[* TO 45 AND level:easy", "android"]) {
      expect(unfinished(text, text.length), text).toBe(false);
    }
  });
});

describe("suggest", () => {
  test("offers the field being typed, with its meaning, first", () => {
    const found = suggest("tec", 3, index);
    expect(found[0]).toMatchObject({ insert: "technique_ids:", query: "technique_ids:" });
    expect(found[0]?.meaning).toContain("sear");
  });

  test("offers a value of an array field from the index", () => {
    const found = suggest("technique_ids:se", 16, index);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ insert: "technique_ids:sear", query: "technique_ids:sear" });
  });

  test("offers AND after a term", () => {
    expect(suggest("level:easy A", 12, index).map((s) => s.insert)).toContain("AND");
    expect(suggest("level:easy ", 11, index).map((s) => s.insert)).toEqual(expect.arrayContaining(["AND", "OR"]));
  });

  test("offers the values of main, each as the whole query", () => {
    const found = suggest("level:easy OR main:", 19, index);
    expect(found.map((s) => s.query).sort()).toEqual(["calamari", "lamb", "pork-loin", "salmon", "tagliatelle"].map((v) => `level:easy OR main:${v}`));
  });

  test("keeps the text after the word and a leading minus", () => {
    expect(suggest("-technique_ids:se AND level:easy", 17, index)[0]?.query).toBe("-technique_ids:sear AND level:easy");
  });

  test("quotes a value of several words", () => {
    expect(suggest("ingredients.tags:baking", 23, index)[0]).toMatchObject({ query: 'ingredients.tags:"baking powder"' });
  });

  test("offers range presets for an integer field, none for a date", () => {
    expect(suggest("total_minutes:", 14, index).map((s) => s.insert)).toEqual(["total_minutes:[* TO 30]", "total_minutes:[* TO 45]", "total_minutes:[* TO 90]", "total_minutes:[240 TO *]"]);
    expect(suggest("photos:", 7, index).map((s) => s.insert)).toEqual(["photos:[1 TO *]", "photos:0"]);
    expect(suggest("created_at:", 11, index)).toEqual([]);
    expect(suggest("status:", 7, index)).toEqual([]);
  });

  test("offers the preset a cursor inside a range is typing", () => {
    expect(suggest("total_minutes:[* TO 45", 22, index).map((s) => s.insert)).toEqual(["total_minutes:[* TO 45]"]);
    expect(suggest("total_minutes:[* TO 45", 18, index).map((s) => s.insert)).toContain("total_minutes:[* TO 45]");
  });

  test("offers at most five ready searches on an empty box", () => {
    const found = suggest("", 0, index);
    expect(found.length).toBeGreaterThan(0);
    expect(found.length).toBeLessThanOrEqual(5);
    expect(found.every((s) => s.query === s.insert)).toBe(true);
  });

  test("offers a recipe to open", () => {
    const found = suggest("carb", 4, index);
    expect(found.find((s) => s.open === "carbonara")).toMatchObject({ label: "Tagliatelle Carbonara with Beef Sirloin and Asparagus", query: "id:carbonara" });
  });

  test("gives a field its meaning once: its values, ranges and the operators carry none", () => {
    expect(suggest("mai", 3, index).find((s) => s.insert === "main:")?.meaning).not.toBe("");
    const after = [...suggest("level:easy OR main:", 19, index), ...suggest("total_minutes:", 14, index), ...suggest("level:easy ", 11, index).filter((s) => ["AND", "OR", "NOT"].includes(s.insert))];
    expect(after.length).toBeGreaterThan(0);
    for (const s of after) expect(s.meaning, s.label).toBe("");
  });

  test("offers nothing for an unknown field", () => {
    expect(suggest("colour:", 7, index)).toEqual([]);
  });

  test("answers 20 calls over 500 rows in under 50 ms", () => {
    const big = Array.from({ length: 500 }, (_, i) => row(`r${i}`, `Recipe ${i}`, ["easy", "medium", "hard"][i % 3] as string, `main-${i % 40}`, i, [`t${i % 30}`, "sear"], [`e${i % 20}`], [`g${i % 50}`, "egg"]));
    const queries: [string, number][] = [["tec", 3], ["technique_ids:se", 16], ["level:easy OR main:", 19], ["ingredients.tags:e", 18], ["", 0]];
    const start = performance.now();
    for (let i = 0; i < 20; i++) suggest(...(queries[i % queries.length] as [string, number]), big);
    expect(performance.now() - start).toBeLessThan(50);
  });
});
