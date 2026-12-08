import type { Recipe } from "./recipe.ts";
import { clip } from "./text.ts";

// The cook-session state machine. A session is cooking a step, waiting on one, or finished;
// "expired" is never stored: it is computed when a session is read.

export type CookState = "cooking" | "waiting" | "finished";
export type Answer = "yes" | "partly" | "no";

export type Session = {
  code: string;
  recipe_id: string;
  serves: number;
  state: CookState;
  step: number;
  // While waiting: when the wait is over. While cooking: set only after a wait on this step was confirmed.
  wait_until: string | null;
  // The step's checkpoint question is waiting for an answer.
  asking: boolean;
  last_activity: string;
};

export type Change = Partial<Pick<Session, "state" | "step" | "wait_until" | "asking">>;
export type Outcome = { change?: Change; message?: string };

export class CookError extends Error {
  constructor(
    readonly kind: "not_found" | "expired" | "no_question" | "bad_answer" | "draft" | "broken",
    message: string,
  ) {
    super(message);
  }
}

const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
export const expiryMs = 7 * 24 * 60 * 60 * 1000;

// 256 is a multiple of 32, so masking each byte keeps every character equally likely.
export function randomSuffix(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => alphabet[byte & 31]).join("");
}

export function newCode(recipeId: string, suffix: () => string = randomSuffix): string {
  return `${recipeId}-${suffix()}`;
}

// A whole code or its suffix alone; anything else names no cook.
export function codeSuffix(input: string): { suffix: string; code?: string } | undefined {
  const text = input.trim().toLowerCase();
  if (/^[a-z2-7]{6}$/.test(text)) return { suffix: text };
  const whole = /^[a-z0-9]+(?:-[a-z0-9]+)*-([a-z2-7]{6})$/.exec(text);
  return whole ? { suffix: whole[1]!, code: text } : undefined;
}

export const noCook = (input: string) =>
  new CookError("not_found", `No cook with code '${clip(input)}'. See your open cooks with my_cooks.`);
export const draftRecipe = () => new CookError("draft", "That recipe is still a draft, so it can't be cooked yet.");

export function isExpired(session: Session, now: Date): boolean {
  return session.state !== "finished" && now.getTime() - Date.parse(session.last_activity) > expiryMs;
}

export const expiredCook = (recipeId: string) =>
  new CookError("expired", `This cook session expired. Start it again with cook('${recipeId}').`);

export function checkLive(session: Session, now: Date): void {
  if (isExpired(session, now)) throw expiredCook(session.recipe_id);
}

// A stored session the state machine can follow: a published recipe, a step it has, a wait with an
// end and a question on a step that asks one. Anything else is a dead end, said in plain words.
export function isSound(session: Session, recipe: Recipe | undefined): recipe is Recipe {
  if (recipe?.status !== "published" || recipe.id !== session.recipe_id) return false;
  const step = Number.isInteger(session.step) ? recipe.steps[session.step - 1] : undefined;
  if (!step || session.step < 1) return false;
  if (session.state === "waiting" && session.wait_until === null) return false;
  return !session.asking || step.checkpoint !== undefined;
}

export function checkSound(session: Session, recipe: Recipe | undefined): Recipe {
  if (!isSound(session, recipe)) {
    throw new CookError("broken", `This cook can't go on. Start it again with cook('${clip(session.recipe_id)}').`);
  }
  return recipe;
}

const stepOf = (session: Session, recipe: Recipe) => recipe.steps[session.step - 1]!;

function advance(session: Session, recipe: Recipe): Change {
  if (session.step >= recipe.steps.length) return { state: "finished", asking: false, wait_until: null };
  return { step: session.step + 1, wait_until: null, asking: false };
}

function wait(session: Session, recipe: Recipe, now: Date): Change | undefined {
  const hours = stepOf(session, recipe).wait_hours?.min;
  if (hours === undefined) return undefined;
  return { state: "waiting", wait_until: new Date(now.getTime() + hours * 3_600_000).toISOString() };
}

// The cook says the step is done.
export function next(session: Session, recipe: Recipe, confirmWait: boolean, now: Date): Outcome {
  checkLive(session, now);
  if (session.state === "finished" || session.asking) return {};
  if (session.state === "waiting") return confirmWait ? { change: { state: "cooking" } } : {};

  // A step whose wait was confirmed has had its checkpoint and its wait: it is done.
  if (session.wait_until === null) {
    if (stepOf(session, recipe).checkpoint) return { change: { asking: true } };
    const waiting = wait(session, recipe, now);
    if (waiting) return { change: waiting };
  }
  return { change: advance(session, recipe) };
}

export function answer(session: Session, recipe: Recipe, given: Answer, now: Date): Outcome {
  checkLive(session, now);
  const checkpoint = session.state === "cooking" && session.asking ? stepOf(session, recipe).checkpoint : undefined;
  if (!checkpoint) throw new CookError("no_question", "There's no question waiting. Say next to go on.");
  if (!checkpoint.answers.includes(given)) throw new CookError("bad_answer", `Answer ${either(checkpoint.answers)}.`);

  // An empty change still saves: the answer is activity.
  if (given === "partly") return { change: {}, message: checkpoint.fix };
  if (given === "no") return { change: {}, message: `${checkpoint.fix} Still stuck? Ask debug_dinner.` };
  return { change: { asking: false, ...(wait(session, recipe, now) ?? advance(session, recipe)) } };
}

// What to tell the cook about where the session stands, when no answer of theirs says more.
export function statusMessage(session: Session, recipe: Recipe): string | null {
  const step = stepOf(session, recipe);
  if (session.state === "finished") {
    return `That was the last step: ${recipe.title} is done. Log how it went with finish_cook('${session.code}').`;
  }
  if (session.state === "waiting") {
    const label = step.label.charAt(0).toLowerCase() + step.label.slice(1);
    const until = session.wait_until!.slice(0, 16).replace("T", " ");
    return `Waiting: ${label} until ${until} UTC. Say 'continue ${session.code}' when it's done.`;
  }
  if (session.asking && step.checkpoint) {
    return `${step.checkpoint.question} Answer ${either(step.checkpoint.answers)} with cook_answer.`;
  }
  return null;
}

function either(words: string[]): string {
  return words.length === 1 ? words[0]! : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`;
}
