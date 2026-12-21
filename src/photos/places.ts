export const photoPlaces = {
  cover: "A cover is the recipe's first photo: it shows first on the recipe page and on the recipe in lists, and it does not show while cooking.",
  step: "A step photo shows under its step on the recipe page, and while cooking it is in that step's attachment_ids in list_cook_steps and get_cook, which get_attachment turns into its download_url.",
  gallery: "A gallery photo, on the recipe but on no step and not first, shows only on the recipe page, in its photo strip, and does not show while cooking.",
  cook: `A cook's own photo shows on the cook, to its cook alone until the cook is done, then under "from the cooks" on the recipe page it cooked; save_cook_as_recipe puts it on the new recipe, the first as its cover.`,
  observation: `An observation photo shows on that step's observation of the cook, to its cook alone until the cook is done, then under "from the cooks" on the recipe page it cooked; save_cook_as_recipe puts it under that step on the new recipe.`,
  technique: "A technique's photo shows on the technique, in get_technique with expand=attachments, and not on a recipe or a cook.",
} as const;

export const listRule =
  "attachment_ids replaces the whole list. A photo you leave out that no step holds leaves the recipe, and nobody can see it again. To add a photo, use add_photo.";

export const longWay = "The long way: add_photo does all three steps and asks where each photo goes.";
