import { readAuthConfig } from "../config.ts";

// PostgREST with the service key: row-level security does not apply. Only the files listed in
// tests/privileged-guard.test.ts may import this.
export function privileged(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  if (!env.SUPABASE_SECRET_KEY) throw new Error("SUPABASE_SECRET_KEY is not set.");
  const headers = new Headers(init.headers);
  headers.set("apikey", env.SUPABASE_SECRET_KEY);
  return fetch(`${readAuthConfig(env).restUrl}${path}`, { ...init, headers });
}

// Supabase Storage with the service key: the private photos bucket, which only the Worker reads and writes.
export function privilegedStorage(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  if (!env.SUPABASE_SECRET_KEY) throw new Error("SUPABASE_SECRET_KEY is not set.");
  const headers = new Headers(init.headers);
  headers.set("apikey", env.SUPABASE_SECRET_KEY);
  return fetch(`${new URL(readAuthConfig(env).restUrl).origin}/storage/v1${path}`, { ...init, headers });
}
