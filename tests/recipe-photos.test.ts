import { expect, it } from "vitest";
import { photosOf } from "../src/api/photos.ts";

const recipe = { attachment_ids: ["a", "b"] };
const steps = [[], ["b", "c"]];
const url = (id: string) => `https://api.x/attachments/${id}/content`;

it("lists the recipe's photos, then step photos not yet listed, naming the first step that holds each", () => {
  expect(photosOf(recipe, steps, "Porchetta", "https://api.x")).toEqual([
    { id: "a", step: null, alt: "Porchetta", url: url("a") },
    { id: "b", step: 2, alt: "Porchetta, step 2", url: url("b") },
    { id: "c", step: 2, alt: "Porchetta, step 2", url: url("c") },
  ]);
});

it("numbers a step photo by the first step that holds it", () => {
  const twice = [["x"], ["x"]];
  expect(photosOf({ attachment_ids: [] }, twice, "T", "https://api.x")).toEqual([
    { id: "x", step: 1, alt: "T, step 1", url: url("x") },
  ]);
});

it("has no photos when there are none or photos are off", () => {
  expect(photosOf({ attachment_ids: [] }, [], "T", "https://api.x")).toEqual([]);
  expect(photosOf(recipe, steps, "T", null)).toEqual([]);
});

it("counts one photo in two cases once, at the step that holds it", () => {
  const id = "0aa00000-0000-4000-8000-00000000000a";
  const photos = photosOf({ attachment_ids: [id] }, [[], [id.toUpperCase()]], "Soup", "https://api.x");
  expect(photos).toEqual([{ id, step: 2, alt: "Soup, step 2", url: url(id) }]);
});
