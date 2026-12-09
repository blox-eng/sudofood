import { routes } from "../api/app.ts";
import { challenge } from "../auth/metadata.ts";
import { authenticate, signInInvalid, signInRequired, signInUnavailable } from "../auth/verify.ts";
import { subjectHeader, unverified } from "./server.ts";
import { rpcError } from "./session-do.ts";

const toolRoutes = new Map(routes.map((route) => [route.operationId, route]));

function calledRoute(message: unknown) {
  if (typeof message !== "object" || message === null) return undefined;
  const { method, params } = message as { method?: unknown; params?: { name?: unknown } };
  if (method !== "tools/call" || typeof params?.name !== "string") return undefined;
  return toolRoutes.get(params.name);
}

export const isCookCall = (message: unknown) => calledRoute(message)?.["x-access"] === "cook";

// Before the transport: a call to a cook tool, alone or in a batch, needs a good token from a live
// session (getUser), read or write, and any token sent must be good. Answers the response to send, or the request to forward.
export async function gate(request: Request, messages: unknown[], env: Env): Promise<Response | Request> {
  const cookCalls = messages.map(calledRoute).filter((route) => route?.["x-access"] === "cook");
  const authorization = request.headers.get("authorization") ?? undefined;

  let subject: string | undefined;
  if (authorization !== undefined || cookCalls.length > 0) {
    const access = await authenticate(authorization, env, cookCalls.length > 0);
    if ("cook" in access) {
      subject = access.cook.userId;
    } else if (access.refused === "unavailable") {
      if (cookCalls.length > 0) return rpcError(503, -32001, signInUnavailable);
      subject = unverified;
    } else {
      const invalid = access.refused === "invalid";
      const res = rpcError(401, -32001, invalid ? signInInvalid : signInRequired);
      res.headers.set("www-authenticate", challenge(env, invalid));
      return res;
    }
  }

  const headers = new Headers(request.headers);
  headers.delete(subjectHeader);
  if (subject !== undefined) headers.set(subjectHeader, subject);
  return new Request(request, { headers });
}
