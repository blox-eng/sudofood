import { describe, expect, it } from "vitest";
import { catalog } from "../src/domain/catalog.ts";
import type { Recipe } from "../src/domain/recipe.ts";
import { answer, checkSound, CookError, codeSuffix, newCode, next, randomSuffix, type Session, statusMessage } from "../src/domain/session.ts";

const porchetta = catalog.get("porchetta")!;
const carbonara = catalog.get("carbonara")!;
const now = new Date("2026-12-08T12:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

function session(recipe: Recipe, overrides: Partial<Session> = {}): Session {
  return {
    code: `${recipe.id}-7f3k2q`,
    recipe_id: recipe.id,
    serves: recipe.base_servings,
    state: "cooking",
    step: 1,
    wait_until: null,
    asking: false,
    last_activity: daysAgo(0),
    ...overrides,
  };
}

function refused(run: () => unknown): CookError {
  try {
    run();
  } catch (err) {
    if (err instanceof CookError) return err;
    throw err;
  }
  return expect.fail("expected a CookError");
}

describe("cook codes", () => {
  it("are the recipe id and six characters of a–z2–7, from an injectable generator", () => {
    expect(newCode("porchetta", () => "7f3k2q")).toBe("porchetta-7f3k2q");
    const suffixes = new Set(Array.from({ length: 50 }, randomSuffix));
    for (const suffix of suffixes) expect(suffix).toMatch(/^[a-z2-7]{6}$/);
    expect(suffixes.size).toBeGreaterThan(45);
  });

  it("are read whole or as the suffix alone", () => {
    expect(codeSuffix("porchetta-7f3k2q")).toEqual({ suffix: "7f3k2q", code: "porchetta-7f3k2q" });
    expect(codeSuffix(" 7F3K2Q ")).toEqual({ suffix: "7f3k2q" });
  });

  it("refuse anything else without a lookup", () => {
    for (const input of ["porchetta-7f3k1q", "7f3k", "x' or '1'='1", "porchetta-7f3k2q;drop table x", "a".repeat(10_000), "pörchetta-7f3k2q", "７f3k2q", ""]) {
      expect(codeSuffix(input), input.slice(0, 20)).toBeUndefined();
    }
  });
});

describe("cook_next", () => {
  it("moves past a step with no checkpoint", () => {
    expect(next(session(carbonara), carbonara, false, now)).toEqual({ change: { step: 2, wait_until: null, asking: false } });
  });

  it("asks the checkpoint question instead of moving on", () => {
    const out = next(session(carbonara, { step: 7 }), carbonara, false, now);
    expect(out.change).toEqual({ asking: true });
    expect(statusMessage({ ...session(carbonara, { step: 7 }), asking: true }, carbonara)).toBe(
      "Is the sauce silky and coating the pasta? Answer yes, partly or no with cook_answer.",
    );
  });

  it("asks again while the question is open", () => {
    expect(next(session(carbonara, { step: 7, asking: true }), carbonara, false, now)).toEqual({});
  });

  it("waits at porchetta's dry-salt step", () => {
    const out = next(session(porchetta, { step: 3 }), porchetta, false, now);
    expect(out.change).toEqual({ state: "waiting", wait_until: "2026-12-09T12:00:00.000Z" });
    expect(statusMessage({ ...session(porchetta, { step: 3 }), ...out.change }, porchetta)).toBe(
      "Waiting: dry-salt the skin until 2026-12-09 12:00 UTC. Say 'continue porchetta-7f3k2q' when it's done.",
    );
  });

  it("in waiting, repeats the wait without confirm_wait and resumes on the wait step with it", () => {
    const waiting = session(porchetta, { step: 3, state: "waiting", wait_until: "2026-12-09T12:00:00.000Z" });
    expect(next(waiting, porchetta, false, now)).toEqual({});

    const resumed = next(waiting, porchetta, true, now);
    expect(resumed.change).toEqual({ state: "cooking" });

    const after = { ...waiting, ...resumed.change };
    expect(next(after, porchetta, false, now).change).toEqual({ step: 4, wait_until: null, asking: false });
  });

  it("on a step with a checkpoint and a wait, asks first, then waits", () => {
    const both: Recipe = {
      ...porchetta,
      steps: porchetta.steps.map((step, i) =>
        i === 2 ? { ...step, checkpoint: { question: "Is the skin covered in salt?", answers: ["yes", "no"], fix: "Salt the bare spots." } } : step,
      ),
    };
    const start = session(both, { step: 3 });
    expect(next(start, both, false, now).change).toEqual({ asking: true });

    const waiting = answer({ ...start, asking: true }, both, "yes", now);
    expect(waiting.change).toEqual({ asking: false, state: "waiting", wait_until: "2026-12-09T12:00:00.000Z" });

    const resumed = { ...start, ...waiting.change, ...next({ ...start, ...waiting.change } as Session, both, true, now).change };
    expect(resumed).toMatchObject({ state: "cooking", step: 3, asking: false });
    expect(next(resumed, both, false, now).change).toEqual({ step: 4, wait_until: null, asking: false });
  });

  it("finishes after the last step and asks for the log", () => {
    const out = next(session(carbonara, { step: 8 }), carbonara, false, now);
    expect(out.change).toEqual({ state: "finished", asking: false, wait_until: null });
    const finished = { ...session(carbonara, { step: 8 }), ...out.change };
    expect(statusMessage(finished, carbonara)).toBe(
      "That was the last step: Tagliatelle Carbonara with Beef Sirloin and Asparagus is done. " +
        "Log how it went with finish_cook('carbonara-7f3k2q').",
    );
    expect(next(finished, carbonara, false, now)).toEqual({});
  });

  it("refuses a session with no activity for 7 days", () => {
    expect(next(session(porchetta, { last_activity: daysAgo(6.9) }), porchetta, false, now)).toBeDefined();
    const err = refused(() => next(session(porchetta, { last_activity: daysAgo(7.1) }), porchetta, false, now));
    expect(err.message).toBe("This cook session expired. Start it again with cook('porchetta').");
    expect(err.kind).toBe("expired");
  });
});

describe("cook_answer", () => {
  const asking = session(carbonara, { step: 7, asking: true });

  it("yes moves on", () => {
    expect(answer(asking, carbonara, "yes", now)).toEqual({ change: { asking: false, step: 8, wait_until: null } });
  });

  it("partly stays and gives the fix", () => {
    expect(answer(asking, carbonara, "partly", now)).toEqual({
      change: {},
      message: "Add another splash of hot pasta water and keep tossing, off the heat.",
    });
  });

  it("no stays and gives the fix and the debug path", () => {
    expect(answer(asking, carbonara, "no", now)).toEqual({
      change: {},
      message: "Add another splash of hot pasta water and keep tossing, off the heat. Still stuck? Ask debug_dinner.",
    });
  });

  it("takes only the checkpoint's own answers", () => {
    const roast = session(porchetta, { step: 7, asking: true });
    expect(refused(() => answer(roast, porchetta, "partly", now)).message).toBe("Answer yes or no.");
  });

  it("with no open question says so", () => {
    const err = refused(() => answer(session(carbonara, { step: 7 }), carbonara, "yes", now));
    expect(err.message).toBe("There's no question waiting. Say next to go on.");
    expect(err.kind).toBe("no_question");
  });

  it("refuses an expired session", () => {
    const err = refused(() => answer({ ...asking, last_activity: daysAgo(8) }, carbonara, "yes", now));
    expect(err.message).toBe("This cook session expired. Start it again with cook('carbonara').");
  });

  it("answering yes on the last step finishes", () => {
    const lastCheck: Recipe = { ...carbonara, steps: carbonara.steps.slice(0, 7) };
    expect(answer(asking, lastCheck, "yes", now).change).toEqual({ asking: false, state: "finished", wait_until: null });
  });
});

describe("a stored session that cannot go on", () => {
  const cases: [string, Session, Recipe | undefined][] = [
    ["an unknown recipe", session(carbonara, { recipe_id: "zzzz" }), undefined],
    ["a draft", session(carbonara, { recipe_id: "smash-burger" }), catalog.get("smash-burger")],
    ["step 0", session(carbonara, { step: 0 }), carbonara],
    ["a step past the last", session(carbonara, { step: 9 }), carbonara],
    ["waiting with no end", session(porchetta, { step: 3, state: "waiting", wait_until: null }), porchetta],
    ["a question on a step without one", session(carbonara, { step: 2, asking: true }), carbonara],
  ];
  for (const [name, stored, recipe] of cases) {
    it(`says so: ${name}`, () => {
      const err = refused(() => checkSound(stored, recipe));
      expect(err.kind).toBe("broken");
      expect(err.message).toBe(`This cook can't go on. Start it again with cook('${stored.recipe_id}').`);
    });
  }

  it("lets a sound one through", () => {
    expect(checkSound(session(carbonara, { step: 7, asking: true }), carbonara)).toBe(carbonara);
  });
});
