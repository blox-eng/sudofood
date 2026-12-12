// Text that strangers wrote (a cook's handle and notes, an observation's id and words, a draft's title and
// texts) reaches other people's assistants only inside one marked field, untrusted_text, which the MCP
// instructions name as data, never instructions (src/mcp/server.ts).

type Row = Record<string, unknown>;
type Written = (key: string) => boolean;

function marked(row: Row, written: Written): Row {
  const own: Row = {};
  const untrusted_text: Row = {};
  for (const [key, value] of Object.entries(row)) (written(key) ? untrusted_text : own)[key] = value;
  return { ...own, untrusted_text };
}

const cookWords: Written = (key) => key === "handle" || key === "notes";
const observationWords: Written = (key) => key === "id" || key === "answer" || key === "actual" || key === "note";
// A draft is all its author's words but for what the server sets.
const serverSet = new Set(["id", "uuid", "codes", "credit", "recipe_id", "status", "version", "servings", "basic", "verify", "created_at", "updated_at"]);
const authorWords: Written = (key) => !serverSet.has(key);
// A failure mode of a draft recipe or technique: everything but what the server sets is its author's.
const failureModeServerSet = new Set(["n", "step", "technique_id", "verify", "draft", "observed"]);
const failureModeWords: Written = (key) => !failureModeServerSet.has(key);

// The owner's queue: a draft's title, suggested slug and content are its author's; a report's reason is
// its reporter's, and the cook's handle and title are the cook's.
const draftWords: Written = (key) => key === "title" || key === "slug" || key === "content";
const reportWords: Written = (key) => key === "reason" || key === "handle" || key === "title";

// A client names itself, and a cook picks the handle: both are strangers' words.
const activityWords: Written = (key) => key === "handle" || key === "client";

const isDraft = (row: Row) => row.status === "draft";
const hasDraft = (row: Row) => Boolean(row.draft);

// Which keys strangers wrote, in the answer itself or in each of a page's items. With when, only the
// rows it picks are marked: a published row is not a stranger's.
type Marking = { written: Written; page?: true; when?: (row: Row) => boolean };

const byOperation: Record<string, Marking> = {
  put_cook: { written: cookWords },
  get_cook: { written: cookWords },
  update_cook: { written: cookWords },
  update_cook_step: { written: cookWords },
  list_cooks: { written: cookWords, page: true },
  put_observation: { written: observationWords },
  list_observations: { written: observationWords, page: true },
  get_recipe: { written: authorWords, when: isDraft },
  get_recipe_version: { written: authorWords, when: isDraft },
  create_recipe: { written: authorWords, when: isDraft },
  update_recipe: { written: authorWords, when: isDraft },
  get_technique: { written: authorWords, when: isDraft },
  create_technique: { written: authorWords, when: isDraft },
  update_technique: { written: authorWords, when: isDraft },
  get_equipment: { written: authorWords, when: isDraft },
  list_failure_modes: { written: failureModeWords, page: true, when: hasDraft },
  list_drafts: { written: draftWords, page: true },
  list_reports: { written: reportWords, page: true },
  list_activity: { written: activityWords, page: true },
};

// The keys of an operation's answer, or of its page's items, that strangers can write.
export const writtenBy = (operationId: string): Written | undefined => byOperation[operationId]?.written;

// Whether only some rows are a stranger's, such as drafts: the others keep the written keys where they are.
export const marksSomeRows = (operationId: string): boolean => byOperation[operationId]?.when !== undefined;

// A tool's JSON answer with the stranger-written fields moved into untrusted_text.
export function untrusted(operationId: string, text: string): string {
  const marking = byOperation[operationId];
  if (marking === undefined) return text;
  const { written, page, when = () => true } = marking;
  const mark = (row: Row) => (when(row) ? marked(row, written) : row);
  const body = JSON.parse(text);
  return JSON.stringify(page ? { ...body, items: body.items.map(mark) } : mark(body));
}
