import { z } from "@hono/zod-openapi";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { clip } from "../domain/text.ts";
import { type Answer, done, errorResult } from "./errors.ts";
import type { State } from "./server.ts";
import { untrusted } from "./untrusted.ts";

type Args = Record<string, unknown>;

// What a job calls. answer runs a route as that route's own tool does, with its untrusted marking, its
// confirm form, the checkpoint and the vote. read runs a route bare, for a part the job marks and merges.
// state is the call's signed state, on the retry of a form or a question.
export type JobTools = {
  state: State | undefined;
  answer: (operationId: string, args: Args) => Promise<Answer>;
  read: (operationId: string, args: Args) => Promise<Response>;
};

// One tool for one thing a cook asks, over one or more routes. routes names every route it may call,
// the first being the one whose answer it gives; parts names the keys it adds to that answer, by route.
export type Job = {
  name: string;
  title: string;
  description: string;
  effect: "read" | "write" | "destroy";
  idempotent: boolean;
  // As a route's x-access: "public" needs no live session, "cook" needs one, "owner" the owner's account.
  access: "public" | "cook" | "owner";
  input: z.ZodObject;
  routes: string[];
  parts?: Record<string, string>;
  run: (args: Args, tools: JobTools) => Promise<Answer>;
};

// A tool's input: a strict object, so a misspelt key is refused with the names the tool takes.
export function strictInput(tool: string, shape: Record<string, z.ZodType>): z.ZodObject {
  const names = Object.keys(shape);
  const takes = names.length === 0 ? "takes no input" : `takes: ${names.join(", ")}`;
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys" ? `Unknown input ${issue.keys.map((key) => `'${clip(key)}'`).join(", ")}. ${tool} ${takes}.` : undefined,
  });
}

// A job calls only the routes it names: the parity test proves reach and access from them.
export function ownRoutes(job: Job, tools: JobTools): JobTools {
  const own = (operationId: string) => {
    if (!job.routes.includes(operationId)) throw new Error(`${job.name} calls ${operationId}, which its routes do not name`);
  };
  return {
    state: tools.state,
    answer: (operationId, args) => {
      own(operationId);
      return tools.answer(operationId, args);
    },
    read: (operationId, args) => {
      own(operationId);
      return tools.read(operationId, args);
    },
  };
}

// An answer from answer with parts added to its JSON; its other content, such as get_recipe's cover
// link, stays. A tool error or a form has no JSON to add to, so it passes as it is.
export function withParts(answer: Answer, parts: Args): Answer {
  if (answer.outcome !== "ok") return answer;
  const [first, ...rest] = (answer.result as CallToolResult).content;
  const json = first?.type === "text" ? (JSON.parse(first.text) as Args) : {};
  return done([{ type: "text", text: JSON.stringify({ ...json, ...parts }) }, ...rest]);
}

// A part's JSON with strangers' words under untrusted_text, as its route's own tool marks them.
const marked = async (operationId: string, res: Response) => JSON.parse(untrusted(operationId, await res.text())) as Args;
const merged = (answer: Args, parts: Args) => done([{ type: "text", text: JSON.stringify({ ...answer, ...parts }) }]);

const getMe: Job = {
  name: "get_me",
  title: "Who I am and my kitchen",
  description:
    "Returns the signed-in cook: account id, handle, level, score and what the next level takes, " +
    "and their kitchen (equipment, pantry and avoided techniques), or kitchen: null when none is saved yet. Needs a sudo.food sign-in.",
  effect: "read",
  idempotent: true,
  access: "cook",
  input: strictInput("get_me", {}),
  routes: ["me", "get_kitchen"],
  parts: { kitchen: "get_kitchen" },
  run: async (_args, { read }) => {
    const [me, kitchen] = await Promise.all([read("me", {}), read("get_kitchen", {})]);
    if (!me.ok) return errorResult(me);
    // No kitchen saved yet is an answer, not a failure.
    if (!kitchen.ok && kitchen.status !== 404) return errorResult(kitchen);
    return merged(await marked("me", me), { kitchen: kitchen.ok ? await marked("get_kitchen", kitchen) : null });
  },
};

export const jobs: Job[] = [getMe];
