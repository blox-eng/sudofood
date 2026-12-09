import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { ApiEnv } from "../../auth/verify.ts";
import { cookDb } from "../../store/db.ts";
import { errorResponse, serverErrorResponse } from "../errors.ts";

export const me = createRoute({
  method: "get",
  path: "/v1/me",
  operationId: "me",
  summary: "Who is signed in",
  description:
    "Returns the signed-in cook's handle, the name others see on their cooks, or null when they have not chosen one yet. " +
    "Needs a sudo.food sign-in.",
  "x-access": "cook",
  "x-effect": "read",
  responses: {
    200: {
      description: "The signed-in cook.",
      content: {
        "application/json": {
          schema: z.object({ handle: z.string().nullable() }).openapi("Me"),
          example: { handle: "pasta_cook" },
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
    // Row-level security answers only the cook's own profile.
    const res = await cookDb(c.env, c.get("cook").token)("/profiles?select=handle");
    if (!res.ok) throw new Error(`profiles answered ${res.status}`);
    const rows = (await res.json()) as { handle: string }[];
    return c.json({ handle: rows[0]?.handle ?? null }, 200);
  });
}
