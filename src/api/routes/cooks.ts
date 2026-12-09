import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { ApiEnv, Cook } from "../../auth/verify.ts";
import { readConfig } from "../../config.ts";
import { catalog } from "../../domain/catalog.ts";
import type { Recipe } from "../../domain/recipe.ts";
import { servingsMessage } from "../../domain/scale.ts";
import {
  answer,
  type Change,
  codeSuffix,
  checkLive,
  checkSound,
  draftRecipe,
  expiredCook,
  expiryMs,
  isExpired,
  isSound,
  newCode,
  next,
  noCook,
  type Outcome,
  randomSuffix,
  type Session,
  statusMessage,
} from "../../domain/session.ts";
import { writeRefusal } from "../../limits.ts";
import { type CookDb, cookDb } from "../../store/db.ts";
// Allowed to use the privileged client (see tests/privileged-guard.test.ts): cooks cannot write their
// own sessions, so the Worker writes them for the verified cook alone.
import { privileged } from "../../store/privileged.ts";
import { ApiError, errorResponse, serverErrorResponse, strictQuery, writeLimitResponses } from "../errors.ts";
import { page, pageQuery, pageSchema } from "../list.ts";
import { scaled, stepSchema, unknownRecipe } from "./recipes.ts";

const columns = "code,recipe_id,serves,state,step,wait_until,asking,last_activity";
const exampleOrigin = "https://sudo.food";

const cookSchema = z
  .object({
    code: z.string().openapi({ description: "The cook code. Its last six characters alone also name the cook." }),
    recipe_id: z.string(),
    title: z.string(),
    serves: z.number(),
    state: z.enum(["cooking", "waiting", "finished"]),
    step_number: z.number().openapi({ description: "The step the cook is on, from 1." }),
    steps_total: z.number(),
    step: stepSchema.nullable().openapi({ description: "The step, with the weights it uses scaled. null when finished." }),
    question: z
      .object({ text: z.string(), answers: z.array(z.enum(["yes", "partly", "no"])) })
      .nullable()
      .openapi({ description: "The checkpoint question waiting for cook_answer, or null." }),
    wait_until: z.string().nullable().openapi({ description: "While waiting: when the wait is over." }),
    message: z.string().nullable().openapi({ description: "What to tell the cook, as it is: a question, a fix, a wait." }),
    last_activity: z.string(),
  })
  .openapi("Cook");

const summarySchema = cookSchema
  .pick({ code: true, recipe_id: true, title: true, serves: true, state: true, step_number: true, steps_total: true, wait_until: true, last_activity: true })
  .openapi("CookSummary");

type CookView = z.infer<typeof cookSchema>;

function view(session: Session, recipe: Recipe, origin: string, message?: string): CookView {
  const checkpoint = session.state === "cooking" && session.asking ? recipe.steps[session.step - 1]!.checkpoint : undefined;
  return {
    ...summary(session, recipe),
    step: session.state === "finished" ? null : scaled(recipe, session.serves, origin).steps[session.step - 1]!,
    question: checkpoint ? { text: checkpoint.question, answers: checkpoint.answers } : null,
    message: message ?? statusMessage(session, recipe),
  };
}

function summary(session: Session, recipe: Recipe): z.infer<typeof summarySchema> {
  const { code, recipe_id, serves, state, step, wait_until, last_activity } = session;
  return {
    code,
    recipe_id,
    title: recipe.title,
    serves,
    state,
    step_number: step,
    steps_total: recipe.steps.length,
    wait_until: state === "waiting" ? wait_until : null,
    last_activity,
  };
}

const exampleSession: Session = {
  code: "carbonara-7f3k2q",
  recipe_id: "carbonara",
  serves: 4,
  state: "cooking",
  step: 7,
  wait_until: null,
  asking: true,
  last_activity: "2026-12-08T19:30:00+00:00",
};
const example = view(exampleSession, catalog.get("carbonara")!, exampleOrigin);

const codeParam = z.object({
  code: z
    .string()
    .openapi({ param: { name: "code", in: "path" }, description: "The cook code, or its last six characters.", example: "7f3k2q" }),
});

const signIn = {
  401: errorResponse("No sign-in, or one that is not valid for sudo.food. The WWW-Authenticate header says where to sign in."),
  503: errorResponse("Sign-in is unavailable; reading still works."),
  500: serverErrorResponse,
};
const noSuchCook = errorResponse("No cook of the signed-in cook's has that code.");
const expired = errorResponse("The cook had no activity for 7 days. The message says how to start it again.");
const cookResponse = (description: string) => ({ description, content: { "application/json": { schema: cookSchema, example } } });

export const startCook = createRoute({
  method: "post",
  path: "/v1/cooks",
  operationId: "cook",
  summary: "Start a cook",
  description:
    "Starts cooking a recipe for a number of servings and returns the cook code and step 1, with the weights the step " +
    "uses scaled. Give the cook one step at a time; when they say a step is done, call cook_next. The code, or its last " +
    "six characters, continues the cook in any chat. Needs a sudo.food sign-in.",
  "x-access": "cook",
  "x-effect": "write",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              recipe: z
                .string({ error: "recipe is a recipe id, like 'carbonara'." })
                .min(1, { error: "recipe is a recipe id, like 'carbonara'." })
                .openapi({ description: "The recipe id.", example: "carbonara" }),
              serves: z
                .number({ error: servingsMessage })
                .int({ error: servingsMessage })
                .min(1, { error: servingsMessage })
                .max(100, { error: servingsMessage })
                .optional()
                .openapi({ description: "Servings, 1 to 100. Defaults to the recipe's base servings.", example: 4 }),
            })
            .openapi({ example: { recipe: "carbonara", serves: 4 } }),
        },
      },
    },
  },
  responses: {
    201: cookResponse("The cook has started: its code and step 1."),
    400: errorResponse("serves is not a whole number from 1 to 100, or recipe is missing."),
    404: errorResponse("No recipe has that id. The message names the closest ids, or where to see them all."),
    409: errorResponse("The recipe is still a draft."),
    ...signIn,
    ...writeLimitResponses,
  },
});

export const cookNext = createRoute({
  method: "post",
  path: "/v1/cooks/{code}/next",
  operationId: "cook_next",
  summary: "Next step",
  description:
    "Tells sudo.food the cook has done the current step. Returns the next step; or, at a checkpoint, a question for the " +
    "cook (question, and message to show them) whose answer goes to cook_answer; or, at a long wait, when to come back. " +
    "While waiting, call it with confirm_wait: true once the cook says the wait is over: the cook goes on from that same " +
    "step. After the last step the cook is finished: ask for a rating and notes and log it. Needs a sudo.food sign-in.",
  "x-access": "cook",
  "x-effect": "write",
  request: {
    params: codeParam,
    body: {
      required: false,
      content: {
        "application/json": {
          schema: z
            .object({
              confirm_wait: z
                .boolean({ error: "confirm_wait is true or false." })
                .optional()
                .openapi({ description: "true once the cook says a wait is over.", example: true }),
            })
            .openapi({ example: { confirm_wait: true } }),
        },
      },
    },
  },
  responses: {
    200: cookResponse("Where the cook stands now."),
    400: errorResponse("confirm_wait is not true or false."),
    404: noSuchCook,
    409: errorResponse("The cook moved on in another chat at the same moment."),
    410: expired,
    ...signIn,
  },
});

export const cookAnswer = createRoute({
  method: "post",
  path: "/v1/cooks/{code}/answer",
  operationId: "cook_answer",
  summary: "Answer a checkpoint",
  description:
    "Sends the cook's answer to the checkpoint question. yes moves on to the next step (or starts a wait); partly and " +
    "no stay on the step and return the fix in message. Needs a sudo.food sign-in.",
  "x-access": "cook",
  "x-effect": "write",
  request: {
    params: codeParam,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              answer: z
                .enum(["yes", "partly", "no"], { error: "answer is yes, partly or no." })
                .openapi({ description: "The cook's answer.", example: "partly" }),
            })
            .openapi({ example: { answer: "partly" } }),
        },
      },
    },
  },
  responses: {
    200: cookResponse("Where the cook stands now; message holds the fix after partly or no."),
    400: errorResponse("The answer is not one this question takes."),
    404: noSuchCook,
    409: errorResponse("No question is waiting, or the cook moved on in another chat at the same moment."),
    410: expired,
    ...signIn,
  },
});

export const cookStatus = createRoute({
  method: "get",
  path: "/v1/cooks/{code}",
  operationId: "cook_status",
  summary: "Where a cook stands",
  description:
    "Returns a cook's current step with its weights scaled, the question waiting for an answer, or the wait. " +
    "Takes the code or its last six characters. Needs a sudo.food sign-in.",
  "x-access": "cook",
  "x-effect": "read",
  request: { params: codeParam },
  responses: {
    200: cookResponse("Where the cook stands."),
    404: noSuchCook,
    410: expired,
    ...signIn,
  },
});

export const myCooks = createRoute({
  method: "get",
  path: "/v1/cooks",
  operationId: "my_cooks",
  summary: "My open cooks",
  description:
    "Lists the signed-in cook's cooks that are neither finished nor expired, most recently active first. " +
    "Needs a sudo.food sign-in.",
  "x-access": "cook",
  "x-effect": "read",
  request: { query: strictQuery(pageQuery) },
  responses: {
    200: {
      description: "The open cooks, in pages.",
      content: {
        "application/json": {
          schema: pageSchema(summarySchema),
          example: { items: [summary(exampleSession, catalog.get("carbonara")!)], next_cursor: null },
        },
      },
    },
    400: errorResponse("limit or cursor is not valid."),
    ...signIn,
  },
});

export const cookRoutes = [startCook, myCooks, cookStatus, cookNext, cookAnswer];

async function rows(res: Response): Promise<Session[]> {
  if (!res.ok) throw new Error(`cook_sessions answered ${res.status}`);
  return (await res.json()) as Session[];
}

// Reads go with the cook's own token: row-level security shows them only their own sessions, so
// another cook's code finds nothing. A stored session the Worker cannot follow ends in plain words.
export async function load(db: CookDb, input: string, now: Date): Promise<{ session: Session; recipe: Recipe }> {
  const wanted = codeSuffix(input);
  if (!wanted) throw noCook(input);
  const session = (await rows(await db(`/cook_sessions?select=${columns}&code=like.*-${wanted.suffix}`))).find(
    (row) => wanted.code === undefined || row.code === wanted.code,
  );
  if (!session) throw noCook(input);
  checkLive(session, now);
  return { session, recipe: checkSound(session, catalog.get(session.recipe_id)) };
}

// Writes go through the service role (cooks cannot write sessions themselves), always for the cook
// the token names. The database stamps last_activity and refuses to move a session idle for 7 days.
function sessionWriter(env: Env, userId: string) {
  const write = (path: string, method: string, body: object) =>
    privileged(env, `/cook_sessions?${path}select=${columns}`, {
      method,
      headers: { "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify(body),
    });

  return {
    // Only from the state the outcome was worked out on: two calls at once cannot both move the cook.
    async save(session: Session, change: Change): Promise<Session> {
      const filter = `user_id=eq.${encodeURIComponent(userId)}&code=eq.${session.code}&last_activity=eq.${encodeURIComponent(session.last_activity)}&`;
      // An empty change still writes, so an answer counts as activity.
      const res = await write(filter, "PATCH", { asking: session.asking, ...change });
      if (res.status === 400 && ((await res.clone().json()) as { code?: string }).code === "P0001") {
        await res.body?.cancel();
        throw expiredCook(session.recipe_id);
      }
      const [saved] = await rows(res);
      if (!saved) throw new ApiError(409, "conflict", "That cook moved on in another chat. See where it stands with cook_status.");
      return saved;
    },

    async insert(recipe: Recipe, serves: number, suffix: () => string): Promise<Session> {
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = newCode(recipe.id, suffix);
        const res = await write("", "POST", { code, user_id: userId, recipe_id: recipe.id, serves, state: "cooking", step: 1 });
        const refused = await writeRefusal(res);
        if (refused) throw refused;
        if (res.status === 409 && ((await res.clone().json()) as { code?: string }).code === "23505") {
          await res.body?.cancel();
          continue;
        }
        return (await rows(res))[0]!;
      }
      throw new Error("No free cook code after 5 tries.");
    },
  };
}

// The suffix generator is a parameter so tests can make codes collide.
export function addCookRoutes(app: OpenAPIHono<ApiEnv>, suffix: () => string = randomSuffix) {
  const move = async (env: Env, cook: Cook, input: string, decide: (session: Session, recipe: Recipe, now: Date) => Outcome) => {
    const now = new Date();
    const { session, recipe } = await load(cookDb(env, cook.token), input, now);
    const { change, message } = decide(session, recipe, now);
    const current = change ? await sessionWriter(env, cook.userId).save(session, change) : session;
    return view(current, recipe, readConfig(env).publicOrigin, message);
  };

  return app
    .openapi(startCook, async (c) => {
      const { recipe: id, serves } = c.req.valid("json");
      const origin = readConfig(c.env).publicOrigin;
      const recipe = catalog.get(id);
      if (!recipe) throw new ApiError(404, "not-found", unknownRecipe(id, catalog.closest(id), origin));
      if (recipe.status === "draft") throw draftRecipe();
      const session = await sessionWriter(c.env, c.get("cook").userId).insert(recipe, serves ?? recipe.base_servings, suffix);
      return c.json(view(session, recipe, origin), 201);
    })
    .openapi(myCooks, async (c) => {
      const { limit, cursor } = c.req.valid("query");
      const since = new Date(Date.now() - expiryMs).toISOString();
      const open = await rows(
        await cookDb(c.env, c.get("cook").token)(
          `/cook_sessions?select=${columns}&state=in.(cooking,waiting)&last_activity=gte.${encodeURIComponent(since)}&order=last_activity.desc`,
        ),
      );
      const now = new Date();
      const items = open.flatMap((session) => {
        const recipe = catalog.get(session.recipe_id);
        return isSound(session, recipe) && !isExpired(session, now) ? [summary(session, recipe)] : [];
      });
      return c.json(page(items, limit, cursor), 200);
    })
    .openapi(cookStatus, async (c) => {
      const { session, recipe } = await load(cookDb(c.env, c.get("cook").token), c.req.valid("param").code, new Date());
      return c.json(view(session, recipe, readConfig(c.env).publicOrigin), 200);
    })
    .openapi(cookNext, async (c) => {
      const confirmWait = (c.req.valid("json") as { confirm_wait?: boolean } | undefined)?.confirm_wait === true;
      return c.json(await move(c.env, c.get("cook"), c.req.valid("param").code, (s, r, now) => next(s, r, confirmWait, now)), 200);
    })
    .openapi(cookAnswer, async (c) => {
      const given = c.req.valid("json").answer;
      return c.json(await move(c.env, c.get("cook"), c.req.valid("param").code, (s, r, now) => answer(s, r, given, now)), 200);
    });
}
