// The deploy's check that Supabase Auth checks the sign-in Turnstile token. The Worker passes that
// token through and never checks it (src/auth/pages.ts), so with Supabase's captcha off nobody would:
// the deploy stops before it changes anything. Supabase's public /settings does not say whether
// captcha is on, so this reads the project's auth settings from the Management API.

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export function captchaProblem(config: Record<string, unknown>): string | undefined {
  if (config.security_captcha_enabled !== true) return "Supabase Auth's captcha is off. Turn it on with the sign-in Turnstile widget's secret (docs/runbooks/go-live.md).";
  if (config.security_captcha_provider !== "turnstile") {
    return `Supabase Auth's captcha uses ${String(config.security_captcha_provider)}, not turnstile (docs/runbooks/go-live.md).`;
  }
  return undefined;
}

export async function checkCaptcha(ref: string, token: string, fetchJson: Fetch = fetch): Promise<string | undefined> {
  if (!/^[a-z0-9]+$/.test(ref)) return "SUPABASE_PROJECT_REF is not set to a project ref.";
  if (!token) return "SUPABASE_ACCESS_TOKEN is not set.";
  const res = await fetchJson(`https://api.supabase.com/v1/projects/${ref}/config/auth`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) return `The Supabase Management API answered ${res.status} to the auth settings.`;
  return captchaProblem((await res.json()) as Record<string, unknown>);
}

if (import.meta.main) {
  const problem = await checkCaptcha(process.env.SUPABASE_PROJECT_REF ?? "", process.env.SUPABASE_ACCESS_TOKEN ?? "");
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  console.log("Supabase Auth checks sign-in tokens with Turnstile.");
}
