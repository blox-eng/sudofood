// The save that turns a cook into its cook's own variation, live at once.
import type { z } from "@hono/zod-openapi";
import { readConfig } from "../config.ts";
import { variationFromCook } from "../domain/replace.ts";
import type { Cook } from "../domain/resolve.ts";
import type { Version } from "../domain/version.ts";
import { db } from "../store/db.ts";
import { privileged } from "../store/privileged.ts";
import { ApiError, rewriteAfterSave, unavailable } from "./errors.ts";
import { byLink, draftError, type Read, readRows } from "./routes/catalog.ts";
import { type CookRow, noCook, type Variation } from "./routes/cooks.ts";
import { addressTaken, askFirst, checkRecipeDraft, freeSlug, publishError, type variationCheck } from "./routes/recipes.ts";
import { variationDiff } from "./variation-diff.ts";

const recipeHolds = 50;
const stepHolds = 10;

// The cook's photos for its variation: each observation's onto its step (1-based), in the order recorded,
// and the cook's own onto the recipe, the first the cover. Publishing adds the step photos after the
// recipe's own, so with none of its own the first step photo is the cover. Own photos first, then the
// steps in order, within the 50 a recipe holds and the 10 a step holds.
function photosFromCook(
  body: Version,
  own: string[],
  observations: { step: number; attachment_ids: string[] }[],
): { body: Version; attachment_ids: string[]; note?: string } {
  const kept = new Set<string>();
  const offered = new Set<string>();
  let recipeFull = false;
  let stepFull = false;
  const keep = (id: string) => {
    offered.add(id);
    if (kept.has(id)) return true;
    if (kept.size >= recipeHolds) {
      recipeFull = true;
      return false;
    }
    kept.add(id);
    return true;
  };
  const attachment_ids = [...new Set(own)].filter(keep);
  const steps = body.steps.map(() => [] as string[]);
  for (const { step, attachment_ids: ids } of [...observations].sort((a, b) => a.step - b.step)) {
    const held = steps[step - 1];
    if (held === undefined) continue;
    for (const id of ids) {
      if (held.includes(id)) continue;
      if (held.length < stepHolds) {
        if (keep(id)) held.push(id);
      } else if (!kept.has(id)) {
        offered.add(id);
        stepFull = true;
      }
    }
  }
  const withPhotos = {
    ...body,
    steps: body.steps.map(({ attachment_ids: _, ...step }, n) => (steps[n]!.length > 0 ? { ...step, attachment_ids: steps[n]! } : step)),
  };
  if (kept.size === offered.size) return { body: withPhotos, attachment_ids };
  const why = [...(stepFull ? [`a step holds ${stepHolds}`] : []), ...(recipeFull ? [`a recipe holds ${recipeHolds}`] : [])].join(" and ");
  return { body: withPhotos, attachment_ids, note: `Kept ${kept.size} of ${offered.size} photos: ${why}.` };
}

// A taken-down recipe's text stays down: no variation is built from a cook of it.
const parentTakenDown = () => new ApiError(409, "recipe-taken-down", "Its recipe was taken down, so nothing can be built on this cook.");

// A variation goes live with exactly the version 1 body the Worker checks here: a write to the draft
// after the check makes publish_own_recipe refuse it (0043). Another recipe may take the address while it
// publishes: then another free one, once. Undefined when the draft is no longer one, as another save of
// the same cook published it first.
async function publishVariation(env: Env, read: Read, author: string, draftId: string): Promise<{ id: string; body: Version } | undefined> {
  const [row] = await readRows<{ body: Version }>(byLink(env), `/recipe_versions?select=body&recipe_id=eq.${draftId}&version=eq.1`);
  if (row === undefined) return undefined;
  await checkRecipeDraft(read, row.body);
  const publish = async () =>
    privileged(env, "/rpc/publish_own_recipe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ author, recipe_id: draftId, slug: await freeSlug(env, row.body.title), checked_body: row.body }),
    });
  let res = await publish();
  if (!res.ok && (await addressTaken(res))) res = await publish();
  if (!res.ok && (await databaseCode(res)) === "PT404") return undefined;
  if (!res.ok) throw await publishError(res);
  return { id: (await res.json()) as string, body: row.body };
}

const databaseCode = async (res: Response) => ((await res.clone().json().catch(() => ({}))) as { code?: string }).code;

// The draft or variation a cook was saved as, or null, and whether the owner hid the cook.
async function linkOf(env: Env, id: string, userId: string) {
  const [row] = await readRows<{ recipe_draft_id: string | null; hidden: boolean }>(byLink(env), `/cooks?select=recipe_draft_id,hidden&id=eq.${id}&user_id=eq.${userId}`);
  if (row === undefined) throw noCook(id);
  return row;
}

// The same, for a cook that may be saved: a hidden one is refused.
export async function savableLink(env: Env, id: string, userId: string) {
  const link = await linkOf(env, id, userId);
  if (link.hidden) throw new ApiError(409, "cook-hidden", "sudo.food's owner hid this cook, so it cannot be saved.");
  return link;
}

type Saved = { status: 200; body: Variation | z.infer<typeof variationCheck> } | { status: 201; body: Variation };

// The caller's own cook, already read, as their variation. The caller checks that the cook is done.
export async function saveVariation(
  env: Env,
  { userId, token }: { userId: string; token: string },
  cook: CookRow,
  { title, note, confirm }: { title?: string; note?: string; confirm?: boolean },
): Promise<Saved> {
  const { id } = cook;
  const service = byLink(env);
  const made = await savableLink(env, id, userId);
  // Before the variation it may already have made: nothing is built on a taken-down recipe.
  const [parent] = await readRows<{ uuid: string; status: string; title: string }>(service, `/recipes?select=uuid,status,title&id=eq.${cook.recipe_id}`);
  if (parent?.status === "taken_down") throw parentTakenDown();
  if (parent === undefined) throw unavailable();
  const [current] = await readRows<{ title: string }>(service, `/recipes_current?select=title&id=eq.${cook.recipe_id}`);
  const origin = readConfig(env).publicOrigin;
  const variation = (recipeId: string, body: Version, kept: string[], photoNote?: string, stale: number[] = []) => ({
    id: recipeId,
    url: `${origin}/recipes/${recipeId}`,
    title: body.title,
    ...(body.note !== undefined && { note: body.note }),
    based_on: { id: cook.recipe_id, title: current?.title ?? parent.title },
    kept,
    ...(photoNote !== undefined && { photo_note: photoNote }),
    ...(stale.length > 0 && {
      rewrite: `Steps that still name an ingredient this recipe no longer has: ${stale.join(", ")}. update_recipe on ${recipeId} rewrites them.`,
    }),
  });
  const write = db(env, token);
  const patch = (path: string, body: unknown, prefer?: string) =>
    privileged(env, path, { method: "PATCH", headers: { "content-type": "application/json", ...(prefer && { prefer }) }, body: JSON.stringify(body) });
  const credit = { based_on_uuid: parent.uuid, based_on_version: cook.version };

  const liveBody = async (recipeId: string) => {
    const [row] = await readRows<{ body: Version }>(service, `/recipes_current?select=body&id=eq.${recipeId}`);
    if (row === undefined) throw unavailable();
    return row.body;
  };
  const live = async (recipeId: string, kept: string[] = [], photoNote?: string, stale?: number[]): Promise<Saved> => ({
    status: 200,
    body: variation(recipeId, await liveBody(recipeId), kept, photoNote, stale),
  });
  const goLive = async (draftId: string, kept: string[], photoNote?: string, stale?: number[]): Promise<Saved> => {
    const published = await publishVariation(env, write, userId, draftId);
    if (published !== undefined) return { status: 201, body: variation(published.id, published.body, kept, photoNote, stale) };
    // Another save of this cook published it first: answer that one. The cook links one draft only,
    // so after this save linked its own the one published is this save's body, and its kept and photo note hold.
    const { recipe_draft_id: now } = await linkOf(env, id, userId);
    const [recipe] = now ? await readRows<{ status: string }>(service, `/recipes?select=status&id=eq.${now}`) : [];
    if (now === null || recipe?.status !== "published") throw unavailable();
    return live(now, kept, photoNote, stale);
  };
  // The variation an earlier save of this cook made: answered as it is, or published now. A new
  // title or note is refused, never dropped: a save does not change a live variation.
  const resave = async (linked: string): Promise<Saved> => {
    const recipeAt = async (recipeId: string) =>
      (await readRows<{ status: string; based_on_uuid: string | null }>(service, `/recipes?select=status,based_on_uuid&id=eq.${recipeId}`))[0];
    let draftId = linked;
    let recipe = await recipeAt(draftId);
    // Publishing moves a draft to its address, and the cook's link moves with it: another save may
    // have published it since this one read the link.
    if (recipe === undefined) {
      const { recipe_draft_id: moved } = await linkOf(env, id, userId);
      if (moved !== null && moved !== draftId) {
        draftId = moved;
        recipe = await recipeAt(draftId);
      }
    }
    if (recipe?.status === "published") {
      const body = await liveBody(draftId);
      if ((title !== undefined && title !== body.title) || (note !== undefined && note !== body.note)) {
        throw new ApiError(409, "already-a-variation", `This cook is already the variation '${draftId}'. Change its title or note with update_recipe.`);
      }
      return { status: 200, body: variation(draftId, body, []) };
    }
    if (recipe?.status === "taken_down") throw new ApiError(409, "variation-taken-down", `Your variation '${draftId}' was taken down by sudo.food's owner.`);
    if (recipe?.status === "rejected") throw new ApiError(409, "already-a-recipe", `This cook became the recipe '${draftId}' already.`);
    if (recipe?.status !== "draft") throw unavailable();
    // A waiting draft goes live only crediting the recipe it came from.
    if (recipe.based_on_uuid === null && !(await patch(`/recipes?id=eq.${draftId}&author_id=eq.${userId}&based_on_uuid=is.null`, credit)).ok) throw unavailable();
    return goLive(draftId, []);
  };

  if (made.recipe_draft_id) return confirm === false ? { status: 200, body: { confirm_needed: false } } : resave(made.recipe_draft_id);

  const [version] = await readRows<{ body: Version }>(service, `/recipe_versions?select=body&recipe_id=eq.${cook.recipe_id}&version=eq.${cook.version}`);
  if (version === undefined) throw unavailable();
  // Every observation, a photo-only one too; in the order recorded, which orders a step's photos.
  const observations = await readRows<Parameters<typeof variationFromCook>[2][number] & { attachment_ids: string[] }>(
    write,
    `/observations?select=step,actual,attachment_ids,created_at&cook_id=eq.${id}&order=created_at,id`,
  );
  const { body: variant, kept } = variationFromCook(version.body, cook.body as unknown as Cook, observations, { title, note });
  // Only files still there: a deleted one stays listed on the cook, and would refuse the whole save.
  const listed = [...new Set([...cook.attachment_ids, ...observations.flatMap((o) => o.attachment_ids)])];
  const there = new Set(
    listed.length === 0
      ? []
      : (await readRows<{ id: string }>(write, `/attachments?select=id&status=eq.uploaded&id=in.(${listed.join(",")})`)).map((file) => file.id),
  );
  const photos = photosFromCook(
    variant,
    cook.attachment_ids.filter((photo) => there.has(photo)),
    observations.map((o) => ({ step: o.step, attachment_ids: o.attachment_ids.filter((photo) => there.has(photo)) })),
  );
  const built = photos.body;
  // The cook's own token makes the draft, so the draft limit and the author are as for create_recipe.
  await checkRecipeDraft(write, built);
  const diff = variationDiff(version.body, built);
  const asked = askFirst(diff, confirm, version.body.title, rewriteAfterSave);
  if (asked !== undefined) return { status: 200, body: asked };
  const res = await write("/rpc/create_recipe_draft", {
    method: "POST",
    body: JSON.stringify({ title: built.title, attachment_ids: photos.attachment_ids, body: built }),
  });
  if (!res.ok) throw await draftError(res, "a recipe draft");
  const draftId = (await res.json()) as string;
  const reject = () => patch(`/recipes?id=eq.${draftId}`, { status: "rejected" });
  // Only the Worker writes where a draft came from (0030). The link holds only while the cook has
  // none, so two saves at once link one draft.
  const credited = await patch(`/recipes?id=eq.${draftId}`, credit);
  const linked = credited.ok
    ? await patch(`/cooks?id=eq.${id}&user_id=eq.${userId}&recipe_draft_id=is.null&select=id`, { recipe_draft_id: draftId }, "return=representation")
    : credited;
  if (!linked.ok) {
    // A draft without its credit must never go live: reject it, and say to try again.
    console.error("cooks: a recipe from a cook lost its credit", linked.status, await linked.text());
    await reject();
    throw unavailable();
  }
  if (((await linked.json()) as unknown[]).length === 0) {
    // Another save of this cook linked its draft first: this one never goes live, and the answer is that one's.
    await reject();
    const { recipe_draft_id: winner } = await linkOf(env, id, userId);
    if (winner === null) throw unavailable();
    return resave(winner);
  }
  // A draft that fails to go live stays linked: the cook's next save publishes it.
  return goLive(draftId, kept, photos.note, diff.stale.map(({ step }) => step));
}
