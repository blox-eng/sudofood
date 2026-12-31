import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ApiEnv } from "../../auth/verify.ts";
import { dohResolver, fetchImage } from "../../photos/fetch-link.ts";
import { photosLink } from "../../photos/link.ts";
import { photoPlaces } from "../../photos/places.ts";
import { maxPhotos, maxSend, photoTypes, tooMuchSent } from "../../photos/send.ts";
import { storePhoto } from "../../photos/store.ts";
import type { PhotoType } from "../../photos/strip.ts";
import { db } from "../../store/db.ts";
import { etagOf } from "../etag.ts";
import { ApiError, errorResponse, unavailable } from "../errors.ts";
import { photoMessage } from "./attachments.ts";
import { stepHolds } from "../save-variation.ts";
import { draftError, draftResponses, draftWrite, ownTechniqueDraft, type Read, readRows } from "./catalog.ts";
import { cookFull, dbError, noCook, ownCook } from "./cooks.ts";
import { addOwnPhotos, changeOwnRecipe, ownRecipe, type RecipeChange, type VersionRow, versionColumns } from "./recipes.ts";

const maxRecipePhotos = 50;
const maxCookPhotos = 50;
const maxTechniquePhotos = 50;
const dataPhotos = 3;
// A link's fetch, every redirect and the body included, ends after this long.
const linkMs = 10_000;
const notFetchable = "That link is not a photo sudo.food can fetch. Send the file, or ask for an upload link.";
const oneStep = "With upload_link, place is one step, such as step:3. Without it, the cook picks each photo's place.";
const askCook = "Ask the cook where each photo goes, then call add_photo again with place.";
export const noPhoto = "Send at least one photo.";

const photoName = z.string().max(200).optional().openapi({ description: "The file's name, to show the cook." });
const photo = z.union(
  [
    z.strictObject({
      link: z.string().openapi({ description: "The photo's http or https address. sudo.food fetches it only from a public address." }),
      name: photoName,
    }),
    z.strictObject({
      data: z
        .base64({ error: "data is the file's bytes in base64." })
        .openapi({ description: "The file's bytes in base64, only for a small image under about 45 KB. Send a phone photo by link, or ask for upload_link." }),
      content_type: z.enum(photoTypes, { error: photoMessage }),
      name: photoName,
    }),
  ],
  { error: "Each photo is {link} or {data, content_type}." },
);
const addPhotoBody = z
  .strictObject({
    recipe_id: z.string().optional().openapi({ description: "Your recipe's id, when the photos are for a recipe.", example: "selfpub-short-ribs" }),
    cook_id: z.uuid({ error: "A cook id is a UUID." }).optional().openapi({ description: "Your cook's id, when the photos are for a cook." }),
    technique_id: z.string().optional().openapi({ description: "Your technique draft's id, when the photos are for a technique." }),
    photos: z
      .array(photo)
      .min(1, { error: noPhoto })
      .max(maxPhotos, { error: `Send at most ${maxPhotos} photos in one call.` })
      .optional()
      .openapi({ description: "The photos. Leave it out with upload_link." }),
    place: z
      .array(z.string())
      .optional()
      .openapi({ description: "Where each photo goes, in the order of photos. For a recipe: cover, gallery or step:N. For a cook: cook or step:N. For a technique: technique. Such as step:2. With upload_link: one step, or none." }),
    confirm: z.boolean().optional().openapi({ description: "false asks where each photo goes and stores nothing, even with place." }),
    upload_link: z
      .literal(true)
      .optional()
      .openapi({ description: `true answers an address for the cook instead, where they send up to ${maxPhotos} photos at once and pick where each goes, or with one step as place, all to that step. Send no photos with it.` }),
  })
  .refine((body) => [body.recipe_id, body.cook_id, body.technique_id].filter((id) => id !== undefined).length === 1, {
    error: "Send recipe_id or cook_id, one of them. For a technique's photos, send technique_id alone.",
  })
  .refine((body) => body.upload_link === undefined || body.photos === undefined, { error: "Send photos, or upload_link: true without photos." })
  .refine(({ upload_link, place }) => upload_link === undefined || place === undefined || (place.length === 1 && place[0]!.startsWith("step:")), { error: oneStep })
  .refine((body) => body.upload_link !== undefined || body.photos !== undefined, { error: noPhoto });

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
    message: z.string().openapi({ description: "Every photo by place; or, when confirm_needed, what to ask the cook; or, when done is false, why nothing was added." }),
    confirm_needed: z.literal(true).optional().openapi({ description: "Present when nothing was fetched or stored: ask the cook, then send place." }),
    choices: z.array(choice).optional().openapi({ description: "The places this recipe, cook or technique offers." }),
    place: z
      .array(z.string())
      .optional()
      .openapi({ description: "The place each photo would take: the one sent, or else gallery on a recipe, cook on a cook and technique on a technique." }),
    done: z.literal(false).optional().openapi({ description: "Present when the cook declined or closed the form: nothing was added." }),
    url: z.string().optional().openapi({ description: "With upload_link: the address to give the cook." }),
    expires_at: z.string().optional().openapi({ description: "With upload_link: when the address stops working." }),
  })
  .openapi("PhotosAdded");

export const addPhoto = createRoute({
  ...draftWrite,
  method: "post",
  path: "/photos",
  operationId: "add_photo",
  summary: "Add photos to your recipe, your cook or your technique draft",
  description:
    `Adds photos to your recipe (recipe_id), your cook (cook_id) or your technique draft (technique_id) in one call: each a link sudo.food fetches, or data, the file in base64. At most ${maxPhotos} photos and 20 MB in all, ${dataPhotos} of them as data. ` +
    "data is only for small images under about 45 KB: an MCP request holds 64 KiB. A phone photo goes by link, or by upload_link: true for the cook's own photos. " +
    "sudo.food checks and stores each as confirm_attachment_upload does, without its GPS or other metadata. " +
    "place says where each goes. For a recipe: cover, gallery or step:N. For a cook: cook or step:N. For a technique: technique. Without place, or with confirm: false, nothing is fetched or stored: " +
    "the answer lists the choices; ask the cook where each photo goes, then call again with place. " +
    "A client that shows forms gets one form instead, place as its starting answers: the cook picks each photo's place, and that is what is stored. " +
    "The photos already there stay; the new ones are added. " +
    "On a recipe, a second cover goes to the gallery, a step photo makes a new version of your live recipe at once, and a cover or gallery photo makes none. A library recipe is refused. " +
    "On a cook, a step photo is a new observation of that step, whose id is photo- followed by the photo's id; the step's other observations, its checkpoint answer included, stay as they are. " +
    "On a technique, add_photo takes what update_technique's attachment_ids takes: your own draft, up to 50 photos. " +
    `upload_link: true, for a recipe or a cook and with no photos, stores nothing and answers an address instead. The cook opens it on their phone, signed in to sudo.food as themselves, picks where each photo goes from the same places, and sends up to ${maxPhotos} at once. It works for 24 hours, and its photos are stored as add_photo stores them. With place: ["step:3"] the page is for that step only. ` +
    `${photoPlaces.cover} ${photoPlaces.step} ${photoPlaces.gallery} ${photoPlaces.cook} ${photoPlaces.observation} ${photoPlaces.technique} ` +
    "Needs a sudo.food sign-in.",
  request: { body: { required: true, content: { "application/json": { schema: addPhotoBody } } } },
  responses: {
    200: { description: "Nothing stored: the places to ask the cook about, or with upload_link the address.", content: { "application/json": { schema: addPhotoAnswer } } },
    201: { description: "The photos, stored and placed.", content: { "application/json": { schema: addPhotoAnswer } } },
    400: errorResponse("The body is not photos for one recipe, cook or technique, a place names no step, confirm: true came without place, or upload_link came for a technique."),
    404: errorResponse("No recipe, cook or technique of yours has that id."),
    409: errorResponse(
      "The recipe is a library recipe, whose photos are the owner's to change, or the owner rejected it; the cook is abandoned or hidden; or the technique is published or rejected.",
    ),
    412: errorResponse("The recipe changed while the photos were added. Nothing was added; call again."),
    413: errorResponse(`More than ${dataPhotos} photos' worth of data in one call, or more than 20 MB of photos in all.`),
    422: errorResponse("A link is not a photo sudo.food can fetch, a file is not a photo or is over 5 MB, or the recipe, cook or technique would hold more than 50 photos, or a recipe's step more than 10."),
    ...draftResponses,
  },
});

export const photoRoutes = [addPhoto];

type Photo = z.infer<typeof photo>;
type Steps = NonNullable<RecipeChange["steps"]>;
type Placed = { id: string; place: string };
type Choice = z.infer<typeof choice>;
type Bytes = { bytes: Uint8Array; type: PhotoType };

// Where photos go: a recipe of the caller's, a cook of theirs or a technique draft of theirs, read and
// checked before anything is fetched or stored.
export type Target = {
  noun: "recipe" | "cook" | "technique";
  id: string;
  title: string;
  places: string[];
  steps: Steps;
  choices: Choice[];
  unplaced: string;
  full: (place: string[]) => ApiError | undefined;
  write: (added: string[], place: string[]) => Promise<void>;
  message: (placed: Placed[], secondCovers: Set<number>) => string;
};

const decodedBytes = (data: string) => (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
const count = (n: number, noun = "photo") => (n === 0 ? "none" : n === 1 ? `1 ${noun}` : `${n} ${noun}s`);

// The places named, each one the target offers, and room for the photos: checked before anything is
// fetched or stored.
export function checkPlaces(target: Target, place: string[], photos: number) {
  if (place.length !== photos) throw new ApiError(400, "bad-request", "Send place for each photo.");
  // A technique has no steps, so step:N is no place of its.
  const hasSteps = target.steps.length > 0;
  const places = hasSteps ? `${target.places.join(", ")} or step:N, such as step:2` : target.places.join(", ");
  for (const each of place) {
    const step = hasSteps ? /^step:([1-9]\d*)$/.exec(each) : null;
    if (step && Number(step[1]) > target.steps.length) {
      throw new ApiError(400, "bad-request", `Step ${step[1]} does not exist. This ${target.noun} has ${target.steps.length} steps.`);
    }
    if (!step && !target.places.includes(each)) throw new ApiError(400, "bad-request", `Each place is ${places}.`);
  }
  const full = target.full(place);
  if (full) throw full;
}

const stepChoices = (steps: Steps, shows: string) =>
  steps.map((step, i) => ({ place: `step:${i + 1}`, label: `Step ${i + 1} — ${step.label}`, shows }));

const stepsPlaced = (placed: Placed[], noun: string) =>
  [...new Set(placed.map((each) => each.place).filter((place) => place.startsWith("step:")))]
    .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
    .map((step) => `Step ${step.slice(5)}: ${count(placed.filter((each) => each.place === step).length, noun)}.`);

// The runtime's own decoder: one JS call per byte costs about 100 ms of CPU per MB, past Workers Free's budget.
export const decodeData = (data: string) => Uint8Array.fromBase64(data);

async function bytesOf(env: Env, sent: Photo): Promise<Bytes> {
  if ("data" in sent) return { bytes: decodeData(sent.data), type: sent.content_type };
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
// Each photo is loaded only as it is stored, so one photo's bytes are held at a time.
async function stored(c: Context<ApiEnv>, photos: (() => Promise<Bytes>)[], place: (ids: string[]) => Promise<void>): Promise<string[]> {
  const ids: string[] = [];
  try {
    for (const load of photos) {
      const each = await load();
      ids.push((await storePhoto(c.env, c.get("cook"), each.bytes, each.type)).id);
    }
    await place(ids);
    return ids;
  } catch (err) {
    if (ids.length > 0) await db(c.env, c.get("cook").token)(`/attachments?id=in.(${ids.join(",")})`, { method: "DELETE" });
    throw err;
  }
}

// The first step that has no room for the photos meant for it.
function stepFull(steps: Steps, place: string[]): ApiError | undefined {
  for (const [i, step] of steps.entries()) {
    const held = ((step.attachment_ids as string[] | undefined) ?? []).length;
    const more = place.filter((each) => each === `step:${i + 1}`).length;
    if (more === 0 || held + more <= stepHolds) continue;
    const way = held >= stepHolds ? `${held} photos already. Remove one first.` : `${held} photos already, and a step holds ${stepHolds}. Send at most ${stepHolds - held} for it.`;
    return new ApiError(422, "attachment-limit", `Step ${i + 1} holds ${way}`);
  }
}

async function recipeTarget(c: Context<ApiEnv>, write: Read, recipeId: string): Promise<Target> {
  const recipe = await ownRecipe(write, c.get("cook").userId, recipeId, true);
  const [newest] = await readRows<VersionRow>(write, `/recipe_versions?select=${versionColumns}&recipe_id=eq.${recipe.id}&order=version.desc&limit=1`);
  if (newest === undefined) throw unavailable();
  const steps = newest.body.steps as Steps;
  const etag = await etagOf(newest);
  return {
    noun: "recipe",
    id: recipe.id,
    title: recipe.title,
    places: ["cover", "gallery"],
    steps,
    choices: [
      { place: "cover", label: "Cover", shows: photoPlaces.cover },
      { place: "gallery", label: "Gallery, on no step", shows: photoPlaces.gallery },
      ...stepChoices(steps, photoPlaces.step),
    ],
    unplaced: "gallery",
    full: (place) =>
      stepFull(steps, place) ??
      (recipe.attachment_ids.length + place.length > maxRecipePhotos ? new ApiError(422, "attachment-limit", `This recipe holds ${maxRecipePhotos} photos.`) : undefined),
    write: async (added, place) => {
      // Added to the list as it stands when written, so photos added at the same moment all stay.
      const on = (where: string) => added.filter((_, i) => place[i] === where);
      const photos = { covers: on("cover"), rest: added.filter((_, i) => place[i] !== "cover") };
      if (!place.some((each) => each.startsWith("step:"))) return addOwnPhotos(c, recipe.id, photos);
      const withPhotos = steps.map((step, i) => {
        const more = on(`step:${i + 1}`);
        return more.length === 0 ? step : { ...step, attachment_ids: [...((step.attachment_ids as string[] | undefined) ?? []), ...more] };
      });
      await changeOwnRecipe(c, recipe.id, { steps: withPhotos }, etag, photos);
    },
    message: (placed, secondCovers) => {
      const gallery = placed.flatMap((each, i) => (each.place === "gallery" ? [i] : []));
      return [
        `Cover: ${placed.some((each) => each.place === "cover") ? 1 : "none"}.`,
        ...stepsPlaced(placed, "photo"),
        `Gallery: ${count(gallery.length)}.`,
        ...gallery.map((i) =>
          secondCovers.has(i) ? `Photo ${i + 1} was a second cover, so it is in the gallery, on no step.` : `Photo ${i + 1} is in the gallery, on no step.`,
        ),
      ].join(" ");
    },
  };
}

// Appends to the cook's own photos in a write that holds only while the list is the one just read,
// so a photo added meanwhile is never lost: it is read again.
async function appendToCook(c: Context<ApiEnv>, write: Read, cookId: string, added: string[]) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const cook = await ownCook(c.env, cookId, c.get("cook").userId);
    if (cook === undefined) throw noCook(cookId);
    const res = await write(`/cooks?id=eq.${cookId}&attachment_ids=eq.{${cook.attachment_ids.join(",")}}&select=id`, {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({ attachment_ids: [...cook.attachment_ids, ...added] }),
    });
    if (!res.ok) throw await dbError(res, "a photo");
    if (((await res.json()) as unknown[]).length > 0) return;
  }
  throw unavailable();
}

async function cookTarget(c: Context<ApiEnv>, write: Read, cookId: string): Promise<Target> {
  const cook = await ownCook(c.env, cookId, c.get("cook").userId);
  if (cook === undefined) throw noCook(cookId);
  const [state] = await readRows<{ hidden: boolean }>(write, `/cooks?select=hidden&id=eq.${cookId}`);
  if (cook.status === "abandoned") throw new ApiError(409, "cook-abandoned", "An abandoned cook takes no photo.");
  if (state?.hidden) throw new ApiError(409, "cook-hidden", "A hidden cook takes no photo.");
  const steps = cook.body.steps as Steps;
  return {
    noun: "cook",
    id: cookId,
    title: String(cook.body.title),
    places: ["cook"],
    steps,
    choices: [{ place: "cook", label: "The cook", shows: photoPlaces.cook }, ...stepChoices(steps, photoPlaces.observation)],
    unplaced: "cook",
    full: (place) =>
      cook.attachment_ids.length + place.filter((each) => each === "cook").length > maxCookPhotos ? new ApiError(422, "attachment-limit", cookFull) : undefined,
    write: async (added, place) => {
      const observations = added.flatMap((id, i) =>
        place[i]!.startsWith("step:") ? [{ cook_id: cookId, id: `photo-${id}`, step: Number(place[i]!.slice(5)), attachment_ids: [id] }] : [],
      );
      if (observations.length > 0) {
        const res = await write("/observations", { method: "POST", body: JSON.stringify(observations) });
        if (!res.ok) throw await dbError(res, "a photo's observation");
      }
      const own = added.filter((_, i) => place[i] === "cook");
      if (own.length > 0) await appendToCook(c, write, cookId, own);
    },
    message: (placed) =>
      [`The cook: ${count(placed.filter((each) => each.place === "cook").length)}.`, ...stepsPlaced(placed, "observation photo")].join(" "),
  };
}

// Appends to the draft's photos as appendToCook does, through the author's own write, so the database
// checks the photos and counts the change as it does update_technique's.
async function appendToTechnique(c: Context<ApiEnv>, write: Read, techniqueId: string, added: string[]) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const technique = await ownTechniqueDraft(c, write, techniqueId);
    const res = await write(`/techniques?id=eq.${technique.id}&status=eq.draft&attachment_ids=eq.{${technique.attachment_ids.join(",")}}&select=id`, {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({ attachment_ids: [...technique.attachment_ids, ...added] }),
    });
    if (!res.ok) throw await draftError(res, "a technique's photo");
    if (((await res.json()) as unknown[]).length > 0) return;
  }
  throw unavailable();
}

// A technique's photos show only on the technique itself: one place.
async function techniqueTarget(c: Context<ApiEnv>, write: Read, techniqueId: string): Promise<Target> {
  const technique = await ownTechniqueDraft(c, write, techniqueId);
  return {
    noun: "technique",
    id: technique.id,
    title: technique.name,
    places: ["technique"],
    steps: [],
    choices: [{ place: "technique", label: "The technique", shows: photoPlaces.technique }],
    unplaced: "technique",
    full: (place) =>
      technique.attachment_ids.length + place.length > maxTechniquePhotos ? new ApiError(422, "attachment-limit", `This technique holds ${maxTechniquePhotos} photos.`) : undefined,
    write: (added) => appendToTechnique(c, write, technique.id, added),
    message: (placed) => `The technique: ${count(placed.length)}.`,
  };
}

export function photoTarget(c: Context<ApiEnv>, sent: { recipe_id?: string; cook_id?: string; technique_id?: string }): Promise<Target> {
  const write = db(c.env, c.get("cook").token);
  if (sent.technique_id !== undefined) return techniqueTarget(c, write, sent.technique_id);
  return sent.cook_id !== undefined ? cookTarget(c, write, sent.cook_id) : recipeTarget(c, write, sent.recipe_id!);
}

// Stores the photos where checkPlaces allowed, a second cover in the gallery, and answers each by place.
export async function placePhotos(c: Context<ApiEnv>, target: Target, place: string[], photos: (() => Promise<Bytes>)[]) {
  const secondCovers = new Set(place.flatMap((each, i) => (each === "cover" && place.indexOf("cover") < i ? [i] : [])));
  const places = place.map((each, i) => (secondCovers.has(i) ? "gallery" : each));
  const ids = await stored(c, photos, (added) => target.write(added, places));
  const placed = ids.map((id, i) => ({ id, place: places[i]! }));
  return { added: placed, message: target.message(placed, secondCovers) };
}

export function addPhotoRoutes(app: OpenAPIHono<ApiEnv>) {
  return app.openapi(addPhoto, async (c) => {
    const body = c.req.valid("json");
    const { place, confirm, upload_link } = body;
    if (upload_link) {
      if (body.technique_id !== undefined) {
        throw new ApiError(400, "bad-request", "upload_link is for a recipe or a cook. Send a technique's photos as link or data.");
      }
      const target = await photoTarget(c, body);
      if (place) checkPlaces(target, place, 1);
      const step = place && Number(place[0]!.slice("step:".length));
      const link = await photosLink(c.env, target.noun === "recipe" ? "r" : "c", target.id, step === undefined ? undefined : { n: step, label: target.steps[step - 1]!.label });
      const does = step === undefined ? `pick where each photo goes and send up to ${maxPhotos} at once` : `send up to ${maxPhotos} photos at once, all to step ${step}`;
      const message = `Give the cook this address. Signed in to sudo.food as themselves, they ${does}. It works for 24 hours.`;
      return c.json({ ...link, message }, 200);
    }
    const photos = body.photos!;
    const data = photos.reduce((sum, each) => sum + ("data" in each ? decodedBytes(each.data) : 0), 0);
    if (data > dataPhotos * Number(c.env.PHOTO_MAX_BYTES)) {
      throw new ApiError(413, "too-much-data", `Send at most ${dataPhotos} photos as data in one call, or ask for an upload link.`);
    }
    const target = await photoTarget(c, body);
    const unplaced = photos.map(() => target.unplaced);
    checkPlaces(target, place ?? unplaced, photos.length);
    if (confirm === true && place === undefined) throw new ApiError(400, "bad-request", "Send place for each photo.");
    if (confirm === false || place === undefined) {
      const message = confirm === false ? "Where does each photo go?" : askCook;
      return c.json({ confirm_needed: true as const, message, choices: target.choices, place: place ?? unplaced }, 200);
    }
    // Every link is fetched before any photo is stored, so a link that fails stores nothing. One at a
    // time, and no more than one send's bytes in all, to stay inside the Worker's memory.
    const fetched: Bytes[] = [];
    let held = 0;
    for (const each of photos) {
      const bytes = await bytesOf(c.env, each);
      held += bytes.bytes.length;
      if (held > maxSend) throw new ApiError(413, "too-much-data", tooMuchSent);
      fetched.push(bytes);
    }
    return c.json(await placePhotos(c, target, place, fetched.map((each) => async () => each)), 201);
  });
}
