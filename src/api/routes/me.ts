import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { ApiEnv } from "../../auth/verify.ts";
import { db } from "../../store/db.ts";
import { errorResponse, serverErrorResponse } from "../errors.ts";

export const me = createRoute({
  method: "get",
  path: "/me",
  operationId: "me",
  summary: "Who is signed in",
  description:
    "Returns the signed-in cook's own account id (account_id for the owner's grant tools), their handle, the name others see on their cooks, or null when they have not chosen one yet; " +
    "their level, score and what the next level takes, and whether the owner made them limitless. " +
    "The score counts each of their published recipes that other people's finished cooks gave a 👍 (and not more 👎 than 👍), plus each of those 👍. " +
    "Levels start at scores 3, 10 and 30 and raise the daily and hourly caps on recipes, cooks, observations and files 2.5, 6 and 15 times, but a daily cap never past a quarter of that kind's daily pool for everyone. " +
    "Needs a sudo.food sign-in.",
  "x-access": "cook",
  "x-effect": "read",
  responses: {
    200: {
      description: "The signed-in cook.",
      content: {
        "application/json": {
          schema: z
            .object({
              id: z.uuid().openapi({ description: "Your own account id." }),
              handle: z.string().nullable(),
              level: z.int().openapi({ description: "0 to 3." }),
              score: z.int(),
              next_score: z.int().nullable().openapi({ description: "The score the next level starts at; null at level 3." }),
              next: z.string().nullable().openapi({ description: "What the next level takes, in words; null at level 3." }),
              limitless: z.boolean().openapi({ description: "The owner made this account skip its own caps." }),
            })
            .openapi("Me"),
          example: { id: "3f2b6c1e-8a4d-4e7b-9c2a-5d1f0e6b7a93", handle: "pasta_cook", level: 0, score: 2, next_score: 3, next: "1 more 👍 to level 1", limitless: false },
        },
      },
    },
    401: errorResponse("No sign-in, or one that is not valid for sudo.food. The WWW-Authenticate header says where to sign in."),
    503: errorResponse("Sign-in is unavailable; reading still works."),
    500: serverErrorResponse,
  },
});

export const meRoutes = [me];

export function addMeRoutes(app: OpenAPIHono<ApiEnv>) {
  return app.openapi(me, async (c) => {
    // Row-level security answers only the cook's own profile; my_level only the caller's own level.
    const read = db(c.env, c.get("cook").token);
    const [profile, level] = await Promise.all([
      read("/profiles?select=handle"),
      read("/rpc/my_level", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
    ]);
    if (!profile.ok) throw new Error(`profiles answered ${profile.status}`);
    if (!level.ok) throw new Error(`my_level answered ${level.status}`);
    const rows = (await profile.json()) as { handle: string }[];
    const mine = (await level.json()) as { level: number; score: number; next_score: number | null; limitless: boolean };
    const next = mine.next_score === null ? null : `${mine.next_score - mine.score} more 👍 to level ${mine.level + 1}`;
    return c.json({ id: c.get("cook").userId, handle: rows[0]?.handle ?? null, ...mine, next }, 200);
  });
}
