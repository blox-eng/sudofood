import { refusal } from "../auth/verify.ts";
import { readAuthConfig } from "../config.ts";

function databaseCode(text: string): string | undefined {
  try {
    return (JSON.parse(text) as { code?: string }).code;
  } catch {
    return undefined;
  }
}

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
      const text = await res.text();
      // A trigger's own refusal (PT403, such as linking another person's file) is an answer, not a bad token.
      if (res.status === 403 && databaseCode(text) === "PT403") return new Response(text, res);
      throw refusal(env, "invalid");
    }
    return res;
  };
}
