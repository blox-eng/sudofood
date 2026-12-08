import { readAuthConfig } from "../config.ts";

// PostgREST with the service key: row-level security does not apply. Only the files the plan lists
// may import this (the wrong-code counter in src/auth/pages.ts so far).
export function privileged(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  if (!env.SUPABASE_SECRET_KEY) throw new Error("SUPABASE_SECRET_KEY is not set.");
  const headers = new Headers(init.headers);
  headers.set("apikey", env.SUPABASE_SECRET_KEY);
  return fetch(`${readAuthConfig(env).restUrl}${path}`, { ...init, headers });
}
