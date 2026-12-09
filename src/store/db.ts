import { refusal } from "../auth/verify.ts";
import { readAuthConfig } from "../config.ts";

// PostgREST with the cook's own token, or as anon without one, so row-level security decides what
// each request reaches. The database refusing a token the Worker took means the cook signs in again,
// as for any bad token.
export function db(env: Env, token?: string) {
  const { restUrl, apiKey } = readAuthConfig(env);
  return async (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
    headers.set("accept", "application/json");
    if (init.body !== undefined) headers.set("content-type", "application/json");
    if (apiKey) headers.set("apikey", apiKey);

    const res = await fetch(`${restUrl}${path}`, { ...init, headers });
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw refusal(env, "invalid");
    }
    return res;
  };
}
