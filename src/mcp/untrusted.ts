// Text that strangers wrote (a cook's handle, notes and vote comment, an observation's id and words, a
// draft's title and texts) reaches other people's assistants only inside one marked field, untrusted_text,
// which the MCP instructions name as data, never instructions (src/mcp/server.ts).

type Row = Record<string, unknown>;
// Whether a key of a row holds strangers' words. Without a row, whether it ever can.
type Written = (key: string, row?: Row) => boolean;

function marked(row: Row, written: Written): Row {
  const own: Row = {};
  const untrusted_text: Row = {};
  for (const [key, value] of Object.entries(row)) (written(key, row) ? untrusted_text : own)[key] = value;
  return { ...own, untrusted_text };
}

const cookWords: Written = (key) => key === "handle" || key === "notes" || key === "vote_comment";
// A cook's own replacement, and an ingredient the cook added, is the cook's words, and its name runs
// through the body's steps.
const ownIngredient = (row: Row) =>
  ((row.body as { ingredients?: { replacement?: { from?: string }; added?: object }[] } | undefined)?.ingredients ?? []).some(
    (line) => line.replacement?.from === "own" || line.added !== undefined,
  );
// A cook of a recipe a cook wrote copies that cook's steps and weights into its body.
const recipeByCook = (row?: Row) => row === undefined || row.recipe_written_by_cook === true;
const cookAnswer: Written = (key, row) => cookWords(key) || (key === "body" && (row === undefined || ownIngredient(row) || recipeByCook(row)));
const cookSummaryWords: Written = (key, row) => cookWords(key) || (key === "title" && recipeByCook(row));
// A step's replacement notes can name a cook's own replacement; a step of a cook-written recipe is all
// its author's words but for what the server sets.
const stepServerSet = new Set(["n", "state", "technique", "equipment_ids", "ingredient_ids", "verify_fields", "recipe_written_by_cook"]);
// An added line's id is made from its name (addedId in src/api/routes/cooks.ts), so a step that lists one
// holds the cook's words there too.
const listsAdded = (row?: Row) => row === undefined || ((row.ingredient_ids as string[] | undefined) ?? []).some((id) => id.startsWith("added-"));
const stepWords: Written = (key, row) =>
  key === "replacement_notes" || (key === "ingredient_ids" && listsAdded(row)) || (recipeByCook(row) && !stepServerSet.has(key));
const observationWords: Written = (key) => key === "id" || key === "answer" || key === "actual" || key === "note";
// A draft is all its author's words but for what the server sets.
const serverSet = new Set(["id", "uuid", "codes", "credit", "based_on", "recipe_id", "status", "version", "servings", "basic", "verify", "created_at", "updated_at", "written_by_cook"]);
const authorWords: Written = (key) => !serverSet.has(key);
// A failure mode of a draft recipe or technique: everything but what the server sets is its author's.
const failureModeServerSet = new Set(["n", "step", "technique_id", "verify", "draft", "observed"]);
const failureModeWords: Written = (key) => !failureModeServerSet.has(key);

// The owner's queue: a draft's title and content are its author's; a report's reason is
// its reporter's, and the cook's handle and title are the cook's.
const draftWords: Written = (key) => key === "title" || key === "content";
const reportWords: Written = (key) => key === "reason" || key === "handle" || key === "title";

// A client names itself, and a cook picks the handle: both are strangers' words.
const activityWords: Written = (key) => key === "handle" || key === "client";

const isDraft = (row: Row) => row.status === "draft";
// A recipe a cook wrote went live without the owner's review: its words are the cook's.
const byCook = (row: Row) => isDraft(row) || row.written_by_cook === true;
// A recipe credits its parent by title: a cook-written parent's title is that cook's words, in any recipe.
const parentByCook = (row?: Row) => row === undefined || (row.based_on as Row | null | undefined)?.written_by_cook === true;
const byCookOrAny = (row?: Row) => row === undefined || byCook(row);
const recipeWords: Written = (key, row) => (byCookOrAny(row) && authorWords(key)) || (key === "based_on" && parentByCook(row));
// A list item's title is the only text it carries that its author wrote freely.
const titleWords: Written = (key) => key === "title";
const hasDraft = (row: Row) => Boolean(row.draft);
// What a variation's save asks first names the ingredients and steps of the recipe it is based on: its author's words.
const asks = (row?: Row) => row?.confirm_needed === true;
const askWords: Written = (key) => key === "message" || key === "diff";
const versionOrAsk: Marking = { written: (key, row) => (asks(row) ? askWords(key) : authorWords(key)), when: (row) => asks(row) || byCook(row) };

// Which keys strangers wrote, in the answer itself or in each of a page's items. With when, only the
// rows it picks are marked: a published row is not a stranger's.
// sometimes names the keys that only some rows mark, as body is only for a cook with an ingredient of the cook's own.
type Marking = { written: Written; page?: true; when?: (row: Row) => boolean; sometimes?: (key: string) => boolean };

// A variation's title names ingredients, and so does what finishing a changed cook asks first.
const finishWords: Written = (key, row) =>
  cookAnswer(key, row) || key === "variation_title" || key === "recipe_title" || ((row === undefined || asks(row)) && (askWords(key) || key === "changes"));
const cookMarking: Marking = { written: cookAnswer, sometimes: (key) => key === "body" };

// An offered swap is its recipe author's but for what the server sets.
const offerServerSet = new Set(["n", "from", "id", "grams", "recipe_written_by_cook"]);

const byOperation: Record<string, Marking> = {
  put_cook: cookMarking,
  get_cook: cookMarking,
  update_cook: { written: finishWords, sometimes: (key) => key === "body" || askWords(key) || key === "changes" },
  update_cook_step: cookMarking,
  replace_ingredient: cookMarking,
  clear_replacement: cookMarking,
  add_ingredient: cookMarking,
  list_cook_steps: { written: stepWords, page: true, sometimes: (key) => key !== "replacement_notes" && (key === "ingredient_ids" || !stepServerSet.has(key)) },
  list_cooks: { written: cookSummaryWords, page: true, sometimes: (key) => key === "title" },
  put_observation: { written: observationWords },
  list_observations: { written: observationWords, page: true },
  // A recipe's votes carry other cooks' handles and comments, on every recipe.
  get_recipe: { written: (key, row) => key === "votes" || recipeWords(key, row), sometimes: (key) => key !== "votes" },
  get_recipe_version: { written: authorWords, when: byCook },
  create_recipe: versionOrAsk,
  // A variation's title and note are its cook's words, and the recipe it came from may be a cook's too.
  save_cook_as_recipe: { written: (key) => key === "title" || key === "note" || key === "based_on" || askWords(key) },
  // A recipe's swap, offered for a cook of a cook-written recipe, is that recipe's author's words.
  list_replacements: { written: (key) => !offerServerSet.has(key), page: true, when: (row) => row.from === "swap" && recipeByCook(row) },
  // A cook-written recipe's author is its cook's handle, and its cover's alt is its title.
  list_recipes: { written: (key) => key === "title" || key === "by" || key === "cover", page: true, when: byCook },
  list_recipe_versions: { written: titleWords, page: true, when: byCook },
  update_recipe: versionOrAsk,
  get_technique: { written: authorWords, when: isDraft },
  create_technique: { written: authorWords, when: isDraft },
  update_technique: { written: authorWords, when: isDraft },
  get_equipment: { written: authorWords, when: isDraft },
  list_failure_modes: { written: failureModeWords, page: true, when: hasDraft },
  list_drafts: { written: draftWords, page: true },
  list_reports: { written: reportWords, page: true },
  list_activity: { written: activityWords, page: true },
  // The owner's take-down names the recipe by its title, which may be a cook's words.
  take_down_recipe: { written: (key) => key === "title" || key === "message" },
  restore_recipe: { written: (key) => key === "title" || key === "message" },
  credit_recipe: { written: (key) => key === "title" || key === "message" },
  // A step's choice is labelled with the step's own words: on a cook of another cook's recipe, theirs.
  add_photo: { written: (key) => key === "choices" },
};

// The keys of an operation's answer, or of its page's items, that strangers can write.
export const writtenBy = (operationId: string): Written | undefined => byOperation[operationId]?.written;

// Whether a written key is marked on some rows only, such as a draft's keys or a cook's body: the
// others keep it where it is, so the answer's schema holds it in both places.
export const marksSomeRows = (operationId: string, key: string): boolean => {
  const marking = byOperation[operationId];
  return marking?.when !== undefined || (marking?.sometimes?.(key) ?? false);
};

// A tool's JSON answer with the stranger-written fields moved into untrusted_text.
export function untrusted(operationId: string, text: string): string {
  const marking = byOperation[operationId];
  if (marking === undefined) return text;
  const { written, page, when = () => true } = marking;
  const mark = (row: Row) => (when(row) ? marked(row, written) : row);
  const body = JSON.parse(text);
  return JSON.stringify(page ? { ...body, items: body.items.map(mark) } : mark(body));
}
