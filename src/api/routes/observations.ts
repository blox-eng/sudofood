import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { ApiEnv } from "../../auth/verify.ts";
import { writeRefusal } from "../../limits.ts";
import { photoPlaces } from "../../photos/places.ts";
import { db } from "../../store/db.ts";
import { ApiError, errorResponse, serverErrorResponse, strictQuery, unavailable } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { listQuery, listSchema } from "../list.ts";
import { attachmentRefusal, attachmentSchema, expandAttachments, expandQuery } from "../attachment.ts";
import { listResponses, type Read, reader, readList, readRows, slug } from "./catalog.ts";
import { noCook, ownCook } from "./cooks.ts";

const observations: FieldList = {
  noun: "observations",
  fields: {
    id: { column: "id", type: "text" },
    step: { column: "step", type: "integer", sort: true },
    failure_mode_id: { column: "failure_mode_id", type: "enum" },
    answer: { column: "answer", type: "text" },
    created_at: { column: "created_at", type: "date", sort: true },
  },
};

const observationSchema = z
  .object({
    cook_id: z.uuid(),
    id: z.string(),
    step: z.int(),
    answer: z.string().nullable().openapi({ description: "The cook's answer to the step's checkpoint." }),
    actual: z.record(z.string(), z.number()).nullable().openapi({ description: "What the cook measured, by name, such as core_c." }),
    failure_mode_id: z.string().nullable().openapi({ description: "A failure mode of the step's technique that happened." }),
    note: z.string().nullable(),
    attachment_ids: z.array(z.uuid()),
    created_at: z.string(),
  })
  .openapi("Observation");

type Observation = z.infer<typeof observationSchema>;

const columns = "cook_id,id,step,answer,actual,failure_mode_id,note,attachment_ids,created_at";

const noNul = (text: string) => !text.includes("\u0000");
const wellFormed = (text: string) => text.isWellFormed();

const putBody = z.strictObject({
  step: z.int({ error: "step is a whole number from 1." }).min(1, { error: "step is a whole number from 1." }).max(999).openapi({ example: 5 }),
  answer: z
    .string()
    .max(200, "An answer is at most 200 characters.")
    .refine(noNul, "An answer cannot hold a NUL character.")
    .refine(wellFormed, "An answer cannot hold a broken character (a lone UTF-16 surrogate).")
    .optional()
    .openapi({ description: "The cook's answer to the step's checkpoint, in their words.", example: "Yes, it coats the spoon." }),
  actual: z
    .record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "A measure's name is lowercase, such as core_c."), z.number())
    .refine((measures) => Object.keys(measures).length <= 20, "Send at most 20 measures.")
    .optional()
    .openapi({ description: "What the cook measured, by name: core_c, minutes, grams.", example: { core_c: 52 } }),
  failure_mode_id: z
    .string()
    .regex(slug, "failure_mode_id is the id of a failure mode of the step's technique, such as grey.")
    .optional()
    .openapi({ description: "A failure mode of the step's technique that happened, by its id.", example: "grey" }),
  note: z
    .string()
    .max(4000, "A note is at most 4,000 characters.")
    .refine(noNul, "A note cannot hold a NUL character.")
    .refine(wellFormed, "A note cannot hold a broken character (a lone UTF-16 surrogate).")
    .optional()
    .openapi({ description: "What happened, in the cook's words." }),
  attachment_ids: z
    .array(z.uuid({ error: "attachment_ids holds attachment ids, UUIDs." }))
    .max(50, "An observation holds at most 50 files.")
    .optional()
    .openapi({ description: "Photos of this step: ids of your confirmed uploads." }),
});

const params = z.object({
  id: z.uuid({ error: "A cook id is a UUID." }).openapi({ param: { name: "id", in: "path" }, description: "The cook's id, a UUID." }),
  obsId: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "An observation id is 1 to 64 lowercase letters, digits and hyphens, starting with a letter or digit, such as obs-1.")
    .openapi({ param: { name: "obsId", in: "path" }, description: "An id you choose for the observation, unique in the cook.", example: "obs-1" }),
});

const observationResponse = (description: string) => ({ description, content: { "application/json": { schema: observationSchema } } });

export const putObservation = createRoute({
  method: "put",
  "x-access": "cook",
  "x-effect": "write",
  path: "/cooks/{id}/observations/{obsId}",
  operationId: "put_observation",
  summary: "Record an observation",
  description:
    "Records what happened at one step of your cook, cooking or done: the answer to its checkpoint, what you measured, " +
    "a failure mode of the step's technique, a note, photos. You choose the id, so sending the same body again returns the same observation. " +
    `${photoPlaces.cook} ${photoPlaces.observation} ` +
    "Needs a sudo.food sign-in.",
  request: { params, body: { required: true, content: { "application/json": { schema: putBody } } } },
  responses: {
    200: observationResponse("This observation was already recorded with this body."),
    201: observationResponse("The observation, recorded."),
    400: errorResponse("The body is not an observation, or names a step or failure mode the cook lacks."),
    401: errorResponse("No sign-in, or one that is not valid for sudo.food. The WWW-Authenticate header says where to sign in."),
    404: errorResponse("No cook of yours has that id."),
    409: errorResponse("The id is in use by another observation of the cook, or the cook is abandoned or hidden."),
    415: errorResponse("The body is not JSON."),
    422: errorResponse("An attachment is not yours, or its upload is not confirmed yet."),
    429: errorResponse("You recorded too many observations in the last hour. The detail says when to try again."),
    500: serverErrorResponse,
    503: errorResponse("Sign-in is unavailable, or sudo.food is not answering. Try again in a few minutes."),
  },
});

export const listObservations = createRoute({
  method: "get",
  "x-access": "public",
  "x-effect": "read",
  path: "/cooks/{id}/observations",
  operationId: "list_observations",
  summary: "List a cook's observations",
  description:
    "Lists what happened at the steps of a cook you can read. Filter with Lucene, for example failure_mode_id:grey. " +
    "expand=attachments adds each observation's photos with their download addresses.",
  request: { params: params.pick({ id: true }), query: strictQuery({ ...listQuery(observations).shape, ...expandQuery }) },
  responses: {
    200: {
      description: "A page of observations.",
      content: { "application/json": { schema: listSchema(observationSchema.extend({ attachments: z.array(attachmentSchema).optional() })) } },
    },
    ...listResponses,
    404: errorResponse("No cook you can read has that id."),
  },
});

export const observationRoutes = [putObservation, listObservations];

// jsonb keeps an object's keys in its own order, so a measure sent in another order is the same.
const sameBody = (a: Observation, b: Omit<Observation, "cook_id" | "created_at">) => {
  const sorted = (actual: Record<string, number> | null) => (actual === null ? null : Object.entries(actual).sort(([x], [y]) => (x < y ? -1 : 1)));
  return (
    a.id === b.id &&
    a.step === b.step &&
    a.answer === b.answer &&
    a.failure_mode_id === b.failure_mode_id &&
    a.note === b.note &&
    JSON.stringify(a.attachment_ids) === JSON.stringify(b.attachment_ids) &&
    JSON.stringify(sorted(a.actual)) === JSON.stringify(sorted(b.actual))
  );
};

async function stored(read: Read, cookId: string, id: string): Promise<Observation | undefined> {
  return (await readRows<Observation>(read, `/observations?select=${columns}&cook_id=eq.${cookId}&id=eq.${id}`))[0];
}

export function addObservationRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(putObservation, async (c) => {
      const { userId, token } = c.get("cook");
      const { id: cookId, obsId } = c.req.valid("param");
      const sent = c.req.valid("json");
      const wanted = {
        id: obsId,
        step: sent.step,
        answer: sent.answer ?? null,
        actual: sent.actual ?? null,
        failure_mode_id: sent.failure_mode_id ?? null,
        note: sent.note ?? null,
        attachment_ids: sent.attachment_ids ?? [],
      };
      const recordedBefore = (row: Observation | undefined) => {
        if (row === undefined || !sameBody(row, wanted)) {
          throw new ApiError(409, "id-in-use", "Another observation of this cook has this id. Record this one under a new id.");
        }
        return c.json(row, 200);
      };

      if ((await ownCook(c.env, cookId, userId)) === undefined) throw noCook(cookId);
      const read = db(c.env, token);
      const before = await stored(read, cookId, obsId);
      if (before) return recordedBefore(before);
      // The row-level policy refuses these too, but as a token the database would not take.
      const [cook] = await readRows<{ status: string; hidden: boolean }>(read, `/cooks?select=status,hidden&id=eq.${cookId}`);
      if (cook?.status === "abandoned") throw new ApiError(409, "cook-abandoned", "An abandoned cook takes no observation.");
      if (cook?.hidden) throw new ApiError(409, "cook-hidden", "A hidden cook takes no observation.");

      const res = await read(`/observations?select=${columns}`, {
        method: "POST",
        headers: { prefer: "return=representation" },
        body: JSON.stringify({ cook_id: cookId, ...wanted }),
      });
      if (!res.ok) {
        const refused = (await writeRefusal(res)) ?? (await attachmentRefusal(res));
        if (refused) throw refused;
        const { code, message } = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
        if (code === "23505") return recordedBefore(await stored(read, cookId, obsId));
        if (code === "PT400" && message) throw new ApiError(400, "bad-request", message);
        console.error("observations: the database answered a record", res.status, code, message);
        throw unavailable();
      }
      const [row] = (await res.json()) as Observation[];
      if (row === undefined) throw unavailable();
      return c.json(row, 201);
    })
    .openapi(listObservations, async (c) => {
      const read = await reader(c);
      const { id } = c.req.valid("param");
      if ((await readRows(read, `/cooks?select=id&id=eq.${id}`)).length === 0) throw noCook(id);
      const { expand, ...query } = c.req.valid("query");
      const page = await readList<Observation>(read, "observations", query, observations, { select: columns, cook_id: `eq.${id}` });
      if (expand === undefined) return c.json(page, 200);
      const items = await Promise.all(
        page.items.map(async (item) => ({ ...item, attachments: await expandAttachments(c.env, read, item.attachment_ids) })),
      );
      return c.json({ ...page, items }, 200);
    });
}
