import { expect, it } from "vitest";
import { coverOf, photosOf } from "../src/api/photos.ts";

const recipe = { attachment_ids: ["a", "b"] };
const body = { steps: [{ attachment_ids: [] }, { attachment_ids: ["b", "c"] }] };
const url = (id: string) => `https://api.x/attachments/${id}/content`;

it("lists the recipe's photos, then step photos not yet listed, naming the first step that holds each", () => {
  expect(photosOf(recipe, body, "Porchetta", "https://api.x")).toEqual([
    { id: "a", step: null, alt: "Porchetta", url: url("a") },
    { id: "b", step: 2, alt: "Porchetta, step 2", url: url("b") },
    { id: "c", step: 2, alt: "Porchetta, step 2", url: url("c") },
  ]);
});

it("numbers a step photo by the first step that holds it", () => {
  const twice = { steps: [{ attachment_ids: ["x"] }, { attachment_ids: ["x"] }] };
  expect(photosOf({ attachment_ids: [] }, twice, "T", "https://api.x")).toEqual([
    { id: "x", step: 1, alt: "T, step 1", url: url("x") },
  ]);
});

it("takes the cover from the first photo", () => {
  expect(coverOf(recipe, body, "Porchetta", "https://api.x")?.id).toBe("a");
});

it("has no photos and no cover when there are none or photos are off", () => {
  expect(photosOf({ attachment_ids: [] }, { steps: [] }, "T", "https://api.x")).toEqual([]);
  expect(coverOf({ attachment_ids: [] }, { steps: [] }, "T", "https://api.x")).toBeNull();
  expect(photosOf(recipe, body, "T", null)).toEqual([]);
  expect(coverOf(recipe, body, "T", null)).toBeNull();
});

it("adds a content type when one is known", () => {
  const [a, b] = photosOf(recipe, body, "T", "https://api.x", { a: "image/jpeg" });
  expect(a?.content_type).toBe("image/jpeg");
  expect(b).not.toHaveProperty("content_type");
});

it("reads a step with no photo list, as older versions store it", () => {
  const ids = photosOf({ attachment_ids: ["a"] }, { steps: [{}, { attachment_ids: ["c"] }] }, "T", "https://api.x").map((p) => p.id);
  expect(ids).toEqual(["a", "c"]);
});
