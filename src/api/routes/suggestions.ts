import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { ApiEnv, Cook } from "../../auth/verify.ts";
import { readConfig } from "../../config.ts";
import { catalog } from "../../domain/catalog.ts";
import { parseSuggestion, suggestionIssue } from "../../domain/recipe.ts";
import { fitsGitHub, GitHubError, openIssue } from "../../github/issue.ts";
import { writeRefusal } from "../../limits.ts";
import { cookDb } from "../../store/db.ts";
import { privileged } from "../../store/privileged.ts";
import { ApiError, errorResponse, serverErrorResponse, unavailable, writeLimitResponses } from "../errors.ts";

export const githubDown = "Couldn't send the suggestion right now. Try again in a few minutes.";
const unconfirmed =
  "Couldn't confirm that the suggestion was sent, so it counts toward your limits. Wait a few minutes before you send it again.";
export const tooLong = "This recipe is too long to send. Shorten its notes or steps.";
const recipeMessage = "recipe is the recipe as a JSON object, in the format of the example.";

const example = {
  id: "toast-with-butter",
  title: "Toast with butter",
  base_servings: 1,
  main: "bread",
  level: "easy",
  total_minutes: 5,
  active_minutes: 5,
  ingredients: [
    { id: "bread", name: "Bread", grams: 40, part: "toast" },
    { id: "butter", name: "Butter", grams: 10, part: "toast", swaps: [{ id: "oil", name: "Olive oil", grams: 8 }] },
  ],
  equipment: [{ id: "toaster", name: "Toaster", icon: "toaster" }],
  steps: [{ group: "integration", label: "Toast", text: "Toast the bread, then butter it.", uses: ["bread", "butter"], minutes: 3 }],
  failure_modes: [{ symptoms: ["burnt"], step: 1, cause: "Too long in the toaster.", fix: "Toast it for less time." }],
};

const suggestionSchema = z
  .object({
    issue_number: z.number().openapi({ description: "The suggestion's issue on GitHub." }),
    issue_url: z.string().openapi({ description: "Where the cook can follow it." }),
  })
  .openapi("Suggestion");

export const suggestRecipe = createRoute({
  method: "post",
  path: "/v1/suggestions",
  operationId: "suggest_recipe",
  summary: "Suggest a recipe",
  description:
    "Sends a new recipe to sudo.food's owner. It becomes an issue on GitHub that the owner reviews; the recipe " +
    "shows in the cookbook only once the owner approves it. Weights are in grams for base_servings, and every " +
    "figure is marked to verify. For a change to a recipe that exists, log a cook with the changes instead. " +
    "Needs a sudo.food sign-in.",
  "x-access": "cook",
  "x-effect": "write",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              recipe: z.looseObject({}, { error: recipeMessage }).openapi({
                description:
                  "The recipe: id (lowercase words joined by '-'), title, base_servings, main (an ingredient id), " +
                  "level (easy, medium or hard), total_minutes, active_minutes, ingredients (id, name, grams, part, " +
                  "optional swaps), equipment, steps (group preparation or integration, label, text, uses) and " +
                  "failure_modes (symptoms, step, cause, fix).",
                example,
              }),
            })
            .openapi({ example: { recipe: example } }),
        },
      },
    },
  },
  responses: {
    201: {
      description: "The suggestion's issue, waiting for the owner.",
      content: {
        "application/json": {
          schema: suggestionSchema,
          example: { issue_number: 12, issue_url: "https://github.com/example/sudofood/issues/12" },
        },
      },
    },
    400: errorResponse("The recipe does not fit sudo.food's format; the message names the first fields that do not."),
    401: errorResponse("No sign-in, or one that is not valid for sudo.food. The WWW-Authenticate header says where to sign in."),
    409: errorResponse("A recipe with that id exists, or the cook has no handle yet."),
    ...writeLimitResponses,
    503: errorResponse("Sign-in, the database or GitHub is unavailable, or sudo.food reached its daily limit on public writes."),
    500: serverErrorResponse,
  },
});

export const suggestionRoutes = [suggestRecipe];

async function reach(request: Promise<Response>, what: string): Promise<Response> {
  try {
    return await request;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error(`suggestions: the database did not answer to ${what}`, err);
    throw unavailable();
  }
}

// Sends a cook's recipe as a GitHub issue. The cook's limits are checked, and one write claimed,
// before GitHub hears of it; a claim is given back only when no issue can have opened. Only after the issue
// exists does the Worker record it, so no suggestion row ever points at nothing.
export async function suggest(env: Env, cook: Cook, input: unknown): Promise<z.infer<typeof suggestionSchema>> {
  const origin = readConfig(env).publicOrigin;
  const id = input !== null && typeof input === "object" ? (input as { id?: unknown }).id : undefined;
  if (typeof id === "string" && catalog.get(id)) {
    throw new ApiError(409, "conflict", `A recipe '${id}' exists. Log a cook with your changes instead.`);
  }
  const parsed = parseSuggestion(input);
  if (!parsed.ok) throw new ApiError(400, "bad-request", parsed.errors.slice(0, 3).join("; ").slice(0, 500));

  const db = cookDb(env, cook.token);
  const profiles = await reach(db("/profiles?select=handle"), "the handle");
  if (!profiles.ok) {
    console.error("suggestions: the database answered", profiles.status, "to the handle");
    throw unavailable();
  }
  const handle = ((await profiles.json()) as { handle: string }[])[0]?.handle;
  if (!handle) throw new ApiError(409, "conflict", `Pick a handle first at ${origin}/auth/handle, then send the suggestion again.`);
  // The issue as GitHub will get it, checked against GitHub's limits before anything is claimed or sent.
  const issueToOpen = suggestionIssue(parsed.recipe, handle);
  if (!fitsGitHub(issueToOpen)) throw new ApiError(400, "bad-request", tooLong);

  const claim = await reach(db("/rpc/claim_suggestion", { method: "POST", body: "{}" }), "the claim");
  const refused = await writeRefusal(claim);
  if (refused) throw refused;
  if (!claim.ok) {
    console.error("suggestions: the database answered", claim.status, "to the claim");
    throw unavailable();
  }
  await claim.body?.cancel();

  // A claim is given back only when GitHub is known to have opened no issue; otherwise it stays, so
  // retrying a request GitHub refuses can never spend the App's GitHub allowance without end.
  let issue: { number: number; url: string };
  try {
    issue = await openIssue(env, issueToOpen);
  } catch (err) {
    const mayExist = !(err instanceof GitHubError) || err.issueMayExist;
    console.error("suggestions:", err instanceof GitHubError ? err.message : "the issue failed", mayExist ? "(claim kept)" : "(claim given back)");
    if (mayExist) throw new ApiError(503, "unavailable", unconfirmed);
    await release(env, cook.userId);
    throw new ApiError(503, "unavailable", githubDown);
  }

  // The issue exists and the claim counted it: a failure to record it is logged, not the cook's.
  try {
    const recorded = await privileged(env, "/suggestions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: cook.userId, issue_number: issue.number }),
    });
    if (!recorded.ok) console.error("suggestions: could not record issue", issue.number, "answered", recorded.status, await recorded.text());
  } catch (err) {
    console.error("suggestions: could not record issue", issue.number, err);
  }
  return { issue_number: issue.number, issue_url: issue.url };
}

async function release(env: Env, cook: string): Promise<void> {
  try {
    const res = await privileged(env, "/rpc/release_suggestion", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cook }),
    });
    await res.body?.cancel();
    if (!res.ok) console.error("suggestions: could not give back a claim; the database answered", res.status);
  } catch (err) {
    console.error("suggestions: could not give back a claim", err);
  }
}

export function addSuggestionRoutes(app: OpenAPIHono<ApiEnv>) {
  return app.openapi(suggestRecipe, async (c) => c.json(await suggest(c.env, c.get("cook"), c.req.valid("json").recipe), 201));
}
