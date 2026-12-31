// One confirm form for any tool that acts for the cook or the owner (MCP 2026-07-28 elicitation, form
// mode): a signed state names the tool and a hash of its arguments, so an answer counts only for the
// same call. A form asks for plain answers only, never a secret: the spec forbids form mode for them.
import { type ClientCapabilities, inputRequired, inputResponse, type ServerContext } from "@modelcontextprotocol/server";

// heat: a hash of the changes for which the form asked whether a later step cooks a raw food.
export type ConfirmState = { kind: "confirm"; tool: string; argsHash: string; heat?: string };

type Field =
  | { type: "string"; title: string; description?: string; default?: string; maxLength?: number; minLength?: number; enum?: string[] }
  | { type: "string"; title: string; description?: string; default?: string; oneOf: { const: string; title: string; description?: string }[] }
  | { type: "boolean"; title: string; description?: string; default?: boolean };
export type ConfirmForm = { message: string; properties: Record<string, Field>; required: string[] };

export type ConfirmReply = { kind: "accept"; content: Record<string, unknown> } | { kind: "decline" } | { kind: "cancel" };

// A 2026-07-28 request names its client's capabilities in its _meta. An elicitation capability that
// names neither mode means forms.
export function offersForms(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, ClientCapabilities | undefined> | undefined;
  const elicitation = envelope?.["io.modelcontextprotocol/clientCapabilities"]?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]))
      : value;

// The SHA-256 of a call's arguments, keys sorted, without the fields the form itself fills in.
export async function argsHash(args: Record<string, unknown>, omit: string[]): Promise<string> {
  const kept = Object.fromEntries(Object.entries(args).filter(([key, value]) => !omit.includes(key) && key !== "confirm" && value !== undefined));
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical(kept))));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const secretish = /password|secret|token|api.?key|email|card/i;

// The form's request: refused at build time when a field could ask for a secret.
export function confirmRequest(form: ConfirmForm) {
  for (const [name, field] of Object.entries(form.properties)) {
    if (secretish.test(name) || secretish.test(field.title)) throw new Error(`A confirm form never asks for ${name}.`);
  }
  return inputRequired.elicit({
    message: form.message,
    requestedSchema: { type: "object", properties: form.properties, required: form.required },
  });
}

// The cook's answer to the confirm form: accept with what they filled in, decline, or cancel. Anything
// else, such as a missing answer, reads as cancel, so nothing runs.
export function readConfirm(ctx: ServerContext): ConfirmReply {
  const reply = inputResponse(ctx.mcpReq.inputResponses, "confirm");
  if (reply.kind !== "elicit") return { kind: "cancel" };
  if (reply.action === "accept") return { kind: "accept", content: (reply.content ?? {}) as Record<string, unknown> };
  return reply.action === "decline" ? { kind: "decline" } : { kind: "cancel" };
}
