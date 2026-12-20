import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ApiEnv } from "../../auth/verify.ts";
import { dohResolver, fetchImage } from "../../photos/fetch-link.ts";
import { photoPlaces } from "../../photos/places.ts";
import { storePhoto } from "../../photos/store.ts";
import type { PhotoType } from "../../photos/strip.ts";
import { db } from "../../store/db.ts";
import { etagOf } from "../etag.ts";
import { ApiError, errorResponse, unavailable } from "../errors.ts";
import { photoMessage, photoTypes } from "./attachments.ts";
import { draftResponses, draftWrite, readRows } from "./catalog.ts";
import { changeOwnRecipe, ownRecipe, type RecipeChange, type VersionRow, versionColumns } from "./recipes.ts";

const maxPhotos = 10;
const maxRecipePhotos = 50;
const dataPhotos = 3;
// A link's fetch, every redirect and the body included, ends after this long.
const linkMs = 10_000;
const notFetchable = "That link is not a photo sudo.food can fetch. Send the file, or ask for an upload link.";
const askCook = "Ask the cook where each photo goes, then call add_photo again with place.";

const photoName = z.string().max(200).optional().openapi({ description: "The file's name, to show the cook." });
const photo = z.union(
  [
    z.strictObject({
      link: z.string().openapi({ description: "The photo's http or https address. sudo.food fetches it only from a public address." }),
      name: photoName,
    }),
    z.strictObject({
      data: z.base64({ error: "data is the file's bytes in base64." }).openapi({ description: "The file's bytes in base64." }),
      content_type: z.enum(photoTypes, { error: photoMessage }),
      name: photoName,
    }),
  ],
  { error: "Each photo is {link} or {data, content_type}." },
);
const addPhotoBody = z.strictObject({
  recipe_id: z.string().openapi({ description: "Your recipe's id.", example: "selfpub-short-ribs" }),
  photos: z
    .array(photo)
    .min(1, { error: "Send at least one photo." })
    .max(maxPhotos, { error: `Send at most ${maxPhotos} photos in one call.` }),
  place: z
    .array(z.string())
    .optional()
    .openapi({ description: "Where each photo goes, in the order of photos: cover, gallery or step:N, such as step:2." }),
  confirm: z.boolean().optional().openapi({ description: "false asks where each photo goes and stores nothing, even with place." }),
});

const choice = z.object({
  place: z.string(),
  label: z.string().openapi({ description: "What to show the cook. A step's label is the recipe's own words." }),
  shows: z.string().openapi({ description: "Where a photo in this place shows." }),
});
const addPhotoAnswer = z
  .object({
    added: z
      .array(z.object({ id: z.uuid(), place: z.string() }))
      .optional()
      .openapi({ description: "Each photo stored, in the order sent, with the place it took." }),
    message: z.string().openapi({ description: "Every photo by place; or, when confirm_needed, what to ask the cook." }),
    confirm_needed: z.literal(true).optional().openapi({ description: "Present when nothing was fetched or stored: ask the cook, then send place." }),
    choices: z.array(choice).optional().openapi({ description: "The places this recipe offers." }),
    place: z.array(z.string()).optional().openapi({ description: "The place each photo would take: the one sent, or gallery." }),
  })
  .openapi("PhotosAdded");

export const addPhoto = createRoute({
  ...draftWrite,
  method: "post",
  path: "/photos",
  operationId: "add_photo",
  summary: "Add photos to your recipe",
  description:
    `Adds photos to your recipe in one call: each a link sudo.food fetches, or data, the file in base64. At most ${maxPhotos} photos, ${dataPhotos} of them as data. ` +
    "sudo.food checks and stores each as confirm_attachment_upload does, without its GPS or other metadata. " +
    "place says where each goes: cover, gallery or step:N. Without place, or with confirm: false, nothing is fetched or stored: " +
    "the answer lists the choices; ask the cook where each photo goes, then call again with place. " +
    "A second cover goes to the gallery. The recipe's photos stay; the new ones are added. " +
    "A step photo makes a new version of your live recipe at once; a cover or gallery photo makes none. A library recipe is refused. " +
    `${photoPlaces.cover} ${photoPlaces.step} ${photoPlaces.gallery} ` +
    `A photo of a cook goes on with update_cook or put_observation: ${photoPlaces.cook} ${photoPlaces.observation} ` +
    "Needs a sudo.food sign-in.",
  request: { body: { required: true, content: { "application/json": { schema: addPhotoBody } } } },
  responses: {
    200: { description: "Nothing stored: the places to ask the cook about.", content: { "application/json": { schema: addPhotoAnswer } } },
    201: { description: "The photos, stored and placed.", content: { "application/json": { schema: addPhotoAnswer } } },
    400: errorResponse("The body is not photos for a recipe, a place names no step, or confirm: true came without place."),
    404: errorResponse("No recipe of yours has that id."),
    409: errorResponse("The recipe is a library recipe, whose photos are the owner's to change, or the owner rejected it."),
    412: errorResponse("The recipe changed while the photos were added. Nothing was added; call again."),
    413: errorResponse(`More than ${dataPhotos} photos' worth of data in one call.`),
    422: errorResponse("A link is not a photo sudo.food can fetch, a file is not a photo or is over 5 MB, or the recipe would hold more than 50 photos."),
    ...draftResponses,
  },
});

export const photoRoutes = [addPhoto];

type Photo = z.infer<typeof photo>;
type Steps = NonNullable<RecipeChange["steps"]>;
type Placed = { id: string; place: string };

const decodedBytes = (data: string) => (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

function checkPlaces(place: string[], photos: number, steps: number) {
  if (place.length !== photos) throw new ApiError(400, "bad-request", "Send place for each photo.");
  for (const each of place) {
    const step = /^step:([1-9]\d*)$/.exec(each);
    if (step && Number(step[1]) > steps) throw new ApiError(400, "bad-request", `Step ${step[1]} does not exist. This recipe has ${steps} steps.`);
    if (!step && each !== "cover" && each !== "gallery") throw new ApiError(400, "bad-request", "Each place is cover, gallery or step:N, such as step:2.");
  }
}

const choicesOf = (steps: Steps) => [
  { place: "cover", label: "Cover", shows: photoPlaces.cover },
  { place: "gallery", label: "Gallery, on no step", shows: photoPlaces.gallery },
  ...steps.map((step, i) => ({ place: `step:${i + 1}`, label: `Step ${i + 1} — ${step.label}`, shows: photoPlaces.step })),
];

async function bytesOf(env: Env, sent: Photo): Promise<{ bytes: Uint8Array; type: PhotoType }> {
  if ("data" in sent) return { bytes: Uint8Array.from(atob(sent.data), (char) => char.charCodeAt(0)), type: sent.content_type };
  const signal = AbortSignal.timeout(linkMs);
  const fetched = await fetchImage(sent.link, {
    fetch: (input, init) => fetch(input, { ...init, signal }),
    resolve: dohResolver(fetch),
    maxBytes: Number(env.PHOTO_MAX_BYTES),
  });
  if (!fetched.ok) throw new ApiError(422, "not-fetchable", notFetchable);
  return { bytes: fetched.bytes, type: fetched.contentType };
}

// A refused call keeps none of its photos: their rows go, and the hourly cron removes their files.
async function stored(c: Context<ApiEnv>, photos: { bytes: Uint8Array; type: PhotoType }[], place: (ids: string[]) => Promise<void>): Promise<string[]> {
  const ids: string[] = [];
  try {
    for (const each of photos) ids.push((await storePhoto(c.env, c.get("cook"), each.bytes, each.type)).id);
    await place(ids);
    return ids;
  } catch (err) {
    if (ids.length > 0) await db(c.env, c.get("cook").token)(`/attachments?id=in.(${ids.join(",")})`, { method: "DELETE" });
    throw err;
  }
}

function placedMessage(placed: Placed[], secondCovers: Set<number>): string {
  const count = (n: number) => (n === 0 ? "none" : n === 1 ? "1 photo" : `${n} photos`);
  const steps = [...new Set(placed.map((each) => each.place).filter((place) => place.startsWith("step:")))].sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
  const gallery = placed.flatMap((each, i) => (each.place === "gallery" ? [i] : []));
  return [
    `Cover: ${placed.some((each) => each.place === "cover") ? 1 : "none"}.`,
    ...steps.map((step) => `Step ${step.slice(5)}: ${count(placed.filter((each) => each.place === step).length)}.`),
    `Gallery: ${count(gallery.length)}.`,
    ...gallery.map((i) =>
      secondCovers.has(i) ? `Photo ${i + 1} was a second cover, so it is in the gallery, on no step.` : `Photo ${i + 1} is in the gallery, on no step.`,
    ),
  ].join(" ");
}

export function addPhotoRoutes(app: OpenAPIHono<ApiEnv>) {
  return app.openapi(addPhoto, async (c) => {
    const { recipe_id, photos, place, confirm } = c.req.valid("json");
    const data = photos.reduce((sum, each) => sum + ("data" in each ? decodedBytes(each.data) : 0), 0);
    if (data > dataPhotos * Number(c.env.PHOTO_MAX_BYTES)) {
      throw new ApiError(413, "too-much-data", `Send at most ${dataPhotos} photos as data in one call, or ask for an upload link.`);
    }
    const write = db(c.env, c.get("cook").token);
    const recipe = await ownRecipe(write, c.get("cook").userId, recipe_id, true);
    const [newest] = await readRows<VersionRow>(write, `/recipe_versions?select=${versionColumns}&recipe_id=eq.${recipe.id}&order=version.desc&limit=1`);
    if (newest === undefined) throw unavailable();
    const steps = newest.body.steps as Steps;
    if (place !== undefined) checkPlaces(place, photos.length, steps.length);
    if (recipe.attachment_ids.length + photos.length > maxRecipePhotos) throw new ApiError(422, "attachment-limit", `This recipe holds ${maxRecipePhotos} photos.`);
    if (confirm === true && place === undefined) throw new ApiError(400, "bad-request", "Send place for each photo.");
    if (confirm === false || place === undefined) {
      const message = confirm === false ? "Where does each photo go?" : askCook;
      return c.json({ confirm_needed: true as const, message, choices: choicesOf(steps), place: place ?? photos.map(() => "gallery") }, 200);
    }

    const secondCovers = new Set(place.flatMap((each, i) => (each === "cover" && place.indexOf("cover") < i ? [i] : [])));
    const places = place.map((each, i) => (secondCovers.has(i) ? "gallery" : each));
    const fetched = await Promise.all(photos.map((each) => bytesOf(c.env, each)));
    const etag = await etagOf(newest);
    const ids = await stored(c, fetched, async (added) => {
      // Read again after the fetches, so a photo added meanwhile stays on the list.
      const held = (await ownRecipe(write, c.get("cook").userId, recipe.id, true)).attachment_ids;
      const on = (where: string) => added.filter((_, i) => places[i] === where);
      const attachment_ids = [...on("cover"), ...held, ...added.filter((_, i) => places[i] !== "cover")];
      const stepped = places.some((each) => each.startsWith("step:"));
      const withPhotos = steps.map((step, i) => {
        const more = on(`step:${i + 1}`);
        return more.length === 0 ? step : { ...step, attachment_ids: [...((step.attachment_ids as string[] | undefined) ?? []), ...more] };
      });
      await changeOwnRecipe(c, recipe.id, stepped ? { attachment_ids, steps: withPhotos } : { attachment_ids }, etag);
    });
    const placed = ids.map((id, i) => ({ id, place: places[i]! }));
    return c.json({ added: placed, message: placedMessage(placed, secondCovers) }, 201);
  });
}
