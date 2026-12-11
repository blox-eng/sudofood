import { privileged } from "../store/privileged.ts";

export type Activity = {
  userId: string;
  tool: string;
  outcome: "ok" | "tool_error" | "input_required" | "refused";
  code?: string;
  ms: number;
  era: "modern" | "legacy";
  client?: string;
};

// Cut at 64 characters, not UTF-16 units, so an emoji is never split, and with no NUL or lone surrogate,
// which Postgres refuses in a text value.
const clipped = (text: string | undefined) =>
  text === undefined ? null : Array.from(text.replaceAll("\u0000", "").toWellFormed()).slice(0, 64).join("");

// One row for one tool call, written after the answer. It names the account, the tool and how the call
// went, never an argument, a token or an email. A failed write is logged without ids and never fails the call.
export function recordActivity(env: Env, waitUntil: (promise: Promise<unknown>) => void, row: Activity): void {
  const insert = async () => {
    try {
      const res = await privileged(env, "/rpc/record_mcp_activity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user_id: row.userId,
          tool: row.tool,
          outcome: row.outcome,
          code: clipped(row.code),
          ms: row.ms,
          era: row.era,
          client: clipped(row.client),
        }),
      });
      if (!res.ok) console.error(`activity: the database answered ${res.status}`);
      await res.body?.cancel();
    } catch {
      console.error("activity: the write failed");
    }
  };
  waitUntil(insert());
}
