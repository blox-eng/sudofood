// Text that strangers wrote (a cook's handle and notes, an observation's id and words, a draft's title and
// texts) reaches other people's assistants only inside one marked field, untrusted_text, which the MCP
// instructions name as data, never instructions (src/mcp/server.ts).

type Row = Record<string, unknown>;

function marked(row: Row, written: (key: string) => boolean): Row {
  const own: Row = {};
  const untrusted_text: Row = {};
  for (const [key, value] of Object.entries(row)) (written(key) ? untrusted_text : own)[key] = value;
  return { ...own, untrusted_text };
}

const cookWords = (key: string) => key === "handle" || key === "notes";
const observationWords = (key: string) => key === "id" || key === "answer" || key === "actual" || key === "note";
// A draft is all its author's words but for what the server sets.
const serverSet = new Set(["id", "recipe_id", "status", "version", "servings", "basic", "verify", "created_at", "updated_at"]);

const one = (written: (key: string) => boolean) => (row: Row) => marked(row, written);
const page = (written: (key: string) => boolean) => (list: { items: Row[] }) => ({
  ...list,
  items: list.items.map((row) => marked(row, written)),
});
const draft = (row: Row) => (row.status === "draft" ? marked(row, (key) => !serverSet.has(key)) : row);
// A failure mode of a draft recipe or technique: everything but what the server sets is its author's.
const failureModeServerSet = new Set(["n", "step", "technique_id", "verify", "draft", "observed"]);
const draftFailureModes = (list: { items: Row[] }) => ({
  ...list,
  items: list.items.map((row) => (row.draft ? marked(row, (key) => !failureModeServerSet.has(key)) : row)),
});

// The owner's queue: a draft's title, suggested slug and content are its author's; a report's reason is
// its reporter's, and the cook's handle and title are the cook's.
const draftWords = (key: string) => key === "title" || key === "slug" || key === "content";
const reportWords = (key: string) => key === "reason" || key === "handle" || key === "title";

// A client names itself, and a cook picks the handle: both are strangers' words.
const activityWords = (key: string) => key === "handle" || key === "client";

const byOperation: Record<string, (body: any) => unknown> = {
  put_cook: one(cookWords),
  get_cook: one(cookWords),
  update_cook: one(cookWords),
  update_cook_step: one(cookWords),
  list_cooks: page(cookWords),
  put_observation: one(observationWords),
  list_observations: page(observationWords),
  get_recipe: draft,
  get_recipe_version: draft,
  create_recipe: draft,
  update_recipe: draft,
  get_technique: draft,
  create_technique: draft,
  update_technique: draft,
  get_equipment: draft,
  list_failure_modes: draftFailureModes,
  list_drafts: page(draftWords),
  list_reports: page(reportWords),
  list_activity: page(activityWords),
};

// A tool's JSON answer with the stranger-written fields moved into untrusted_text.
export function untrusted(operationId: string, text: string): string {
  const wrap = byOperation[operationId];
  return wrap === undefined ? text : JSON.stringify(wrap(JSON.parse(text)));
}
