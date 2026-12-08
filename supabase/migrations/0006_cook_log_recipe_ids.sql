-- A log's recipe_id is a recipe id: lowercase words joined by single hyphens, up to 60 characters,
-- so a call straight at PostgREST cannot store anything else in it.
alter table public.cook_logs add constraint cook_logs_recipe_id_check
  check (recipe_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(recipe_id) <= 60);
