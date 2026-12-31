import type { Catalog, Kitchen } from "./fit.ts";
import type { Cook } from "./resolve.ts";
import { forDisplay } from "./scale.ts";
import { hottestFor, type Standard } from "./standards.ts";
import type { Ingredient, Version } from "./version.ts";

const maxTitle = 200;

// What stands in for a recipe line in one cook: one of the recipe's swaps, a kind from the pantry, or
// the cook's own words; from "amount", it is the line itself at other grams. One for a line with no weight has none. A pantry replacement's id is
// the kind's id; never the pantry item's codes.
export type Replacement = {
  from: "swap" | "pantry" | "own" | "amount";
  id: string;
  name: string;
  tags: string[];
  grams?: number;
  grade?: string;
  link_ids?: string[];
};

type Offer = Replacement & { from: "swap" | "pantry" };

export type PantryMatch = { match: "have" } | { match: "swap"; swap_id: string } | { match: "can-replace"; ingredient_id: string };

export const gramsOf = (grams: number | undefined) => (grams === undefined ? {} : { grams });

type PantryItem = Kitchen["pantry"][number];

const kindsTagged = (tags: string[], catalog: Pick<Catalog, "ingredients">): Ingredient[] => catalog.ingredients.filter((kind) => tags.includes(kind.id));
const held = (pantry: PantryItem[], kindId: string | undefined) => kindId !== undefined && pantry.some((item) => item.ingredient_id === kindId);

// What the pantry holds for each line, by the spec's rules 1 to 5 (§2); a line it holds nothing for is absent.
export function pantryMatches(version: Pick<Version, "ingredients">, pantry: PantryItem[], catalog: Pick<Catalog, "ingredients">): Record<string, PantryMatch> {
  const matches: Record<string, PantryMatch> = {};
  for (const line of version.ingredients) {
    const swaps = (line.swaps ?? []).map((swap) => ({ swap, kind: kindsTagged(swap.tags ?? [], catalog)[0]?.id }));
    const kinds = kindsTagged(line.tags, catalog);
    const graded = swaps.find(({ swap, kind }) => swap.grade !== undefined && pantry.some((item) => item.ingredient_id === kind && item.grade === swap.grade));
    const anyGrade = swaps.find(({ kind }) => held(pantry, kind));
    const kind = kinds.find((one) => held(pantry, one.id));
    if (graded) matches[line.id] = { match: "swap", swap_id: graded.swap.id };
    else if (kind !== undefined && kind.id === line.id) matches[line.id] = { match: "have" };
    else if (anyGrade) matches[line.id] = { match: "swap", swap_id: anyGrade.swap.id };
    else if (kind !== undefined) matches[line.id] = { match: "can-replace", ingredient_id: kind.id };
  }
  return matches;
}

// The offers for one line (spec §3.1): the recipe's own swaps, then each pantry kind the line's tags or
// links share. Grams are the line's as given: base servings for a version, the cook's for a cook body.
export function replacementsFor(version: Pick<Version, "ingredients">, lineId: string, pantry: PantryItem[], catalog: Pick<Catalog, "ingredients">): Offer[] {
  const line = version.ingredients.find((one) => one.id === lineId);
  if (line === undefined) return [];
  const swaps: Offer[] = (line.swaps ?? []).map((swap) => ({
    from: "swap",
    id: swap.id,
    name: swap.name,
    tags: swap.tags ?? [],
    ...(swap.grade !== undefined && { grade: swap.grade }),
    ...gramsOf(swap.grams ?? line.grams),
  }));
  const links = new Set([...(line.link_ids ?? []), ...(line.swaps ?? []).flatMap((swap) => swap.link_ids ?? [])]);
  const tagged = new Set(kindsTagged(line.tags, catalog).map((kind) => kind.id));
  const pantryKinds: Offer[] = [];
  for (const item of pantry) {
    const kind = catalog.ingredients.find((one) => one.id === item.ingredient_id);
    const shares = tagged.has(item.ingredient_id) || (item.link_ids ?? []).some((id) => links.has(id));
    if (kind === undefined || !shares || pantryKinds.some((offer) => offer.id === kind.id)) continue;
    pantryKinds.push({ from: "pantry", id: kind.id, name: kind.name, tags: kind.tags, ...(item.grade !== undefined && { grade: item.grade }), ...gramsOf(line.grams) });
  }
  return [...swaps, ...pantryKinds];
}

const weighed = (grams: number) => `${forDisplay(grams)} g`;

type CookLine = Cook["ingredients"][number];

// The standard of a food the cook put in, when it is one the recipe did not reckon with: an added food,
// or one in the cook's words or from their pantry that needs more heat than the food it replaces. What the
// recipe itself holds or offers as a swap is its author's choice. Null for no such food.
function newStandard({ name, tags, added, left_out, replacement }: CookLine): Standard | null {
  if (added !== undefined) return hottestFor(tags, name);
  if (left_out || (replacement?.from !== "own" && replacement?.from !== "pantry")) return null;
  const standard = hottestFor(replacement.tags, replacement.name);
  return standard !== null && standard.core_c > (hottestFor(tags, name)?.core_c ?? Number.NEGATIVE_INFINITY) ? standard : null;
}

// The later step that heats a food whose own steps do not, such as the baking of an egg in the dough: the
// last one that lists all the recipe's other ingredients of each of the food's steps, so the food is in
// what it heats. Undefined when one of those steps lists none, or when the recipe's own target there is
// cooler than the food needs: that target is never raised for a food the step does not name.
function laterHeat(version: Version, line: CookLine, holding: number[], standard: Standard, heats: (technique: string) => boolean): number | undefined {
  const beside = holding.map((n) => version.steps[n]!.ingredient_ids.filter((id) => id !== line.id));
  if (beside.length === 0 || beside.some((ids) => ids.length === 0)) return undefined;
  const last = version.steps.findLastIndex((step, n) => n > holding.at(-1)! && heats(step.technique) && beside.flat().every((id) => step.ingredient_ids.includes(id)));
  const step = version.steps[last];
  return step === undefined || (step.target !== undefined && step.target.core_c < standard.core_c) ? undefined : last;
}

// The cook's steps with every change applied again from the recipe's own steps: a note on each step of a
// changed line, and an added line in the step it goes in and in the later step that heats it. A line left
// out stays in its steps, which safety.ts checks. A swap or an added food with a standard hotter than a
// target of its steps raises that target, and gives its last heating step a target when it has none (the
// step targetProblems reads). For a food with no known standard that replaces one with a standard, a
// warning there.
export function withReplacements(version: Version, cook: Cook, heats: (technique: string) => boolean): Cook {
  const steps = cook.steps.map((step, n) => {
    const { replacement_notes: _, target: __, ...rest } = step;
    const own = version.steps[n]?.target;
    const added = cook.ingredients.filter((line) => line.added?.step === n + 1).map((line) => line.id);
    const ingredient_ids = [...(version.steps[n]?.ingredient_ids ?? []), ...added];
    return { ...rest, ingredient_ids, ...(own !== undefined && { target: { ...own } }) } as Cook["steps"][number];
  });
  const notes: string[][] = steps.map(() => []);

  const lastHeating = (holding: number[]) => holding.filter((n) => heats(steps[n]!.technique)).at(-1);
  const reach = (standard: Standard, name: string, holding: number[]) => {
    for (const n of holding) {
      const step = steps[n]!;
      if (step.target === undefined || step.target.core_c >= standard.core_c) continue;
      notes[n]!.push(`raised from ${(version.steps[n]!.target ?? step.target).core_c} °C for ${name}`);
      // The recipe's note speaks of the old temperature, so a raised target drops it.
      step.target = { core_c: standard.core_c, rest_minutes: step.target.rest_minutes };
    }
    const last = lastHeating(holding);
    if (last !== undefined && steps[last]!.target === undefined) {
      notes[last]!.push(`a target of ${standard.core_c} °C for ${name}`);
      steps[last]!.target = { core_c: standard.core_c, rest_minutes: 0 };
    }
  };

  // A food that none of its own steps heats: a later step does, or the cook hears that nothing does.
  const heatLater = (line: CookLine, name: string, holding: number[]) => {
    const standard = newStandard(line);
    if (standard === null || lastHeating(holding) !== undefined) return;
    const later = laterHeat(version, line, holding, standard, heats);
    if (later !== undefined) {
      steps[later]!.ingredient_ids.push(line.id);
      reach(standard, name, [later]);
    }
    const note = later === undefined ? `${name} is not heated in this step. It must reach ${standard.core_c} °C before you serve.` : `${name} must reach ${standard.core_c} °C in step ${later + 1}.`;
    for (const n of holding) notes[n]!.push(note);
  };

  for (const line of cook.ingredients) {
    const { replacement } = line;
    const holding = steps.flatMap((step, n) => (step.ingredient_ids.includes(line.id) ? [n] : []));
    const say = (note: string) => holding.forEach((n) => notes[n]!.push(note));
    if (line.added !== undefined) {
      say(`Add ${weighed(line.grams ?? 0)} ${line.name}.`);
      const standard = hottestFor(line.tags, line.name);
      if (standard === null) continue;
      reach(standard, line.name, holding);
      heatLater(line, line.name, holding);
    } else if (line.left_out) {
      say(`left out: ${line.name}`);
    } else if (replacement?.from === "amount") {
      say(`Use ${weighed(replacement.grams!)} ${line.name}${line.grams === undefined ? "" : `, not ${weighed(line.grams)}`}.`);
    } else if (replacement !== undefined) {
      say(`Use ${replacement.name} in place of ${line.name}${replacement.grams === undefined ? "" : `, ${weighed(replacement.grams)}`}.`);
      const standard = hottestFor(replacement.tags, replacement.name);
      const last = lastHeating(holding);
      if (standard !== null) reach(standard, replacement.name, holding);
      else if (last !== undefined && hottestFor(line.tags, line.name) !== null) {
        notes[last]!.push(`sudo.food has no safe temperature for ${replacement.name}; check it before you serve.`);
      }
      heatLater(line, replacement.name, holding);
    }
  }
  return { ...cook, steps: steps.map((step, n) => (notes[n]!.length > 0 ? { ...step, replacement_notes: notes[n] } : step)) };
}

// Whether no step heats a food the cook put in that needs it. The steps are withReplacements', so a food
// that a later step heats is listed there.
export function neverHeated(cook: Cook, heats: (technique: string) => boolean): boolean {
  return cook.ingredients.some((line) => newStandard(line) !== null && !cook.steps.some((step) => step.ingredient_ids.includes(line.id) && heats(step.technique)));
}

// The foods of the cook that only a later step can heat, by what that step lists, and the steps they went
// in (from 1). A sauce can share its oil with a pan it never meets, so the cook must say that it does.
export function heatedLater(version: Version, cook: Cook): { steps: number[]; later: number }[] {
  return cook.ingredients.flatMap((line) => {
    if (newStandard(line) === null) return [];
    const own = line.added === undefined ? version.steps.flatMap((step, n) => (step.ingredient_ids.includes(line.id) ? [n + 1] : [])) : [line.added.step];
    const steps = own.filter((n) => n !== undefined);
    const later = cook.steps.findIndex((step, n) => step.ingredient_ids.includes(line.id) && !steps.includes(n + 1)) + 1;
    return later === 0 ? [] : [{ steps, later }];
  });
}

export const listed = (names: (string | number)[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

// An id for a name, as a recipe line's: Latin letters and digits, or the word given when it has none.
export const idFor = (name: string, without: string) => name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-|-$/g, "") || without;

// The cook as a recipe of its own (spec §4.2): the version it started from, at its base servings, with
// each changed line at its new grams, written as its replacement or gone, the added lines last, and
// every raised target kept, its path in verify_fields.
export function recipeFromCook(version: Version, cook: Cook, title?: string): Version {
  // A trace never scales back to 0 g, which no recipe line may hold. Older cooks have 0 g for no weight.
  const scaleBack = (grams: number | undefined) => (grams ? { grams: Math.max(0.1, Math.round((grams * version.base_servings * 10) / cook.servings) / 10) } : {});
  const taken = new Set(version.ingredients.map((line) => line.id));
  const freeId = (wanted: string, own?: string) => {
    // Room for a number within the schema's 63 characters.
    const base = wanted.slice(0, 60).replace(/-$/, "");
    let id = base;
    for (let n = 2; taken.has(id) && id !== own; n++) id = `${base}-${n}`;
    taken.add(id);
    return id;
  };
  const renamed = new Map<string, string>();
  const out = new Set<string>();
  const swappedIn: string[] = [];
  const leftOut: string[] = [];
  const moved = new Map<number, number>();
  const ingredients: Version["ingredients"] = [];
  version.ingredients.forEach((line, n) => {
    const { replacement, left_out } = cook.ingredients.find((one) => one.id === line.id) ?? {};
    if (left_out) {
      out.add(line.id);
      leftOut.push(`no ${line.name}`);
      return;
    }
    moved.set(n, ingredients.length);
    if (replacement === undefined) ingredients.push(line);
    else if (replacement.from === "amount") ingredients.push({ ...line, ...scaleBack(replacement.grams) });
    else {
      const id = freeId(replacement.id, line.id);
      renamed.set(line.id, id);
      swappedIn.push(replacement.name);
      ingredients.push({
        id,
        name: replacement.name,
        tags: replacement.tags,
        ...scaleBack(replacement.grams),
        part: line.part,
        role: line.role,
        ...(replacement.from === "own" && replacement.link_ids !== undefined && { link_ids: replacement.link_ids }),
      });
    }
  });
  const added = cook.ingredients.flatMap((line) => {
    if (line.added === undefined) return [];
    const id = freeId(idFor(line.name, "added"));
    ingredients.push({ id, name: line.name, tags: line.tags, ...scaleBack(line.grams), part: "added", role: "seasoning" });
    return [{ id, from: line.id, name: line.name, step: line.added.step }];
  });

  // A pointer names its ingredient by position, so it follows the line, or goes with it.
  const verify = new Set(
    version.verify_fields.flatMap((field) => {
      const [, at, rest] = /^\/ingredients\/(\d+)(.*)$/.exec(field) ?? [];
      if (at === undefined) return [field];
      const to = moved.get(Number(at));
      return to === undefined ? [] : [`/ingredients/${to}${rest}`];
    }),
  );
  const steps = version.steps.map((step, n) => {
    // No grams: the words stay right at any servings.
    const adds = added.filter((line) => line.step === n + 1).map((line) => line.name.replace(/\.$/, ""));
    const target = cook.steps[n]?.target;
    const raised = target !== undefined && (step.target === undefined || target.core_c > step.target.core_c);
    if (raised) verify.add(`/steps/${n}/target`);
    return {
      ...step,
      ...(adds.length > 0 && { text: `${step.text.trimEnd().replace(/[^.!?]$/, "$&.")} Add ${listed(adds)}.` }),
      ingredient_ids: [
        ...step.ingredient_ids.filter((id) => !out.has(id)).map((id) => renamed.get(id) ?? id),
        // A step that heats a food put in at an earlier one lists it in the cook alone.
        ...[...renamed].filter(([from]) => !step.ingredient_ids.includes(from) && cook.steps[n]?.ingredient_ids.includes(from)).map(([, id]) => id),
        ...added.filter((line) => line.step === n + 1 || cook.steps[n]?.ingredient_ids.includes(line.from)).map((line) => line.id),
      ],
      ...(raised && { target }),
    };
  });
  const changes = [...swappedIn, ...added.map((line) => line.name), ...leftOut];
  return {
    ...version,
    title: title ?? defaultTitle(changes.length > 0 ? `${version.title} with ${listed(changes)}` : `${version.title}, a cook's way`),
    main: renamed.get(version.main) ?? version.main,
    verify_fields: [...verify],
    ingredients,
    steps,
  };
}

type Observation = { step: number; actual: Record<string, number> | null; created_at: string };

const kept = (core_c: number, step: number) => `Kept ${core_c} °C at step ${step}: sudo.food does not publish below the safe core temperature.`;

const maxMinutes = 7 * 24 * 60;

// Oldest first; a time that does not parse sorts last.
const timeOf = (at: string) => {
  const time = Date.parse(at);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
};

function byTime(a: string, b: string): number {
  const x = timeOf(a);
  const y = timeOf(b);
  return x === y ? 0 : x < y ? -1 : 1;
}

// The hottest standard of the lines a step holds, in the variation or in the recipe it came from.
function hottestOf(lines: Version["ingredients"]): Standard | null {
  let hottest: Standard | null = null;
  for (const line of lines) {
    const standard = hottestFor(line.tags, line.name);
    if (standard !== null && (hottest === null || standard.core_c > hottest.core_c)) hottest = standard;
  }
  return hottest;
}

// A cook's own variation (spec §4.2): recipeFromCook's body with the cook's latest minutes, numeric
// step parameters and core temperatures carried over. A core temperature never goes under the floor:
// the recipe's own target when the recipe notes why and the step's foods are the recipe's, otherwise
// the hottest standard of every food the step held; both when the cook added a food with a standard.
// A target under it rises to it, read or not.
export function variationFromCook(
  version: Version,
  cook: Cook,
  observations: Observation[],
  wanted: { title?: string; note?: string },
): { body: Version; kept: string[] } {
  const { note: _, ...base } = recipeFromCook(version, cook, wanted.title);

  const latest = new Map<number, Record<string, number>>();
  for (const { step, actual } of [...observations].sort((a, b) => byTime(a.created_at, b.created_at))) {
    if (actual === null || !Number.isInteger(step) || step < 1 || step > base.steps.length) continue;
    latest.set(step, { ...latest.get(step), ...actual });
  }

  const verify = new Set(base.verify_fields);
  const keptLines: string[] = [];
  const steps = base.steps.map((step, n) => {
    const read = latest.get(n + 1) ?? {};
    const next = { ...step, ...(step.parameters !== undefined && { parameters: { ...step.parameters } }) };

    const minutes = typeof read.minutes === "number" && Number.isFinite(read.minutes) ? Math.round(read.minutes) : Number.NaN;
    if (minutes >= 1 && minutes <= maxMinutes && minutes !== step.minutes) {
      next.minutes = minutes;
      verify.add(`/steps/${n}/minutes`);
    }

    for (const [name, value] of Object.entries(read)) {
      const own = step.parameters?.[name];
      if (typeof own !== "number" || !inRange(name, value) || value === own) continue;
      next.parameters![name] = value;
      verify.add(`/steps/${n}/parameters/${name}`);
    }

    const target = step.target;
    if (target === undefined) return next;
    const recipeStep = version.steps[n]!;
    const standard = hottestOf([
      ...base.ingredients.filter((line) => step.ingredient_ids.includes(line.id)),
      ...version.ingredients.filter((line) => recipeStep.ingredient_ids.includes(line.id)),
    ]);
    const swapped = cook.ingredients.some(
      (line) => line.replacement !== undefined && line.replacement.from !== "amount" && !line.left_out && recipeStep.ingredient_ids.includes(line.id),
    );
    const joined = cook.ingredients.some((line) => line.added?.step === n + 1 && hottestFor(line.tags, line.name) !== null);
    const safest = standard?.core_c ?? Number.NEGATIVE_INFINITY;
    const noted = recipeStep.target?.note !== undefined && !swapped;
    const floor = noted ? Math.max(recipeStep.target!.core_c, joined ? safest : Number.NEGATIVE_INFINITY) : safest;

    const core = read.core_c;
    const readable = typeof core === "number" && Number.isFinite(core) && core >= 0 && core <= 300 && core !== target.core_c;
    if (readable && core >= floor) {
      const { note, ...rest } = target;
      const stillUnder = standard !== null && core < standard.core_c;
      next.target = { ...rest, core_c: core, ...(note !== undefined && stillUnder && { note }) };
      verify.add(`/steps/${n}/target`);
    } else if (target.core_c < floor) {
      // The recipe's note no longer speaks for the step's food, read or not: the target rises to the floor.
      next.target = { core_c: floor, rest_minutes: target.rest_minutes };
      verify.add(`/steps/${n}/target`);
      keptLines.push(kept(floor, n + 1));
    } else if (readable) {
      keptLines.push(kept(target.core_c, n + 1));
    }
    return next;
  });

  return { body: { ...base, ...(wanted.note !== undefined && { note: wanted.note }), verify_fields: [...verify], steps }, kept: keptLines };
}

function inRange(name: string, value: number): boolean {
  return Number.isFinite(value) && value >= 0 && (!name.endsWith("_c") || value <= 300);
}

function defaultTitle(title: string): string {
  if (title.length <= maxTitle) return title;
  const cut = title.slice(0, maxTitle + 1);
  return cut.slice(0, cut.lastIndexOf(" ")).trimEnd();
}
