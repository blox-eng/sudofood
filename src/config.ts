export type Config = { publicOrigin: string };

export function readConfig(env: { PUBLIC_ORIGIN?: string }): Config {
  const value = env.PUBLIC_ORIGIN;
  if (!value) throw new Error("PUBLIC_ORIGIN is not set.");

  const url = URL.parse(value);
  const secure = url?.protocol === "https:" || (url?.protocol === "http:" && url.hostname === "localhost");
  if (!url || !secure || url.origin !== value) {
    throw new Error(
      `PUBLIC_ORIGIN must be an https origin, such as https://sudo.food (http only on localhost). Got '${value}'.`,
    );
  }

  return { publicOrigin: url.origin };
}

export type AuthConfig = {
  // The resource every MCP and /v1 bearer token must name in `aud`.
  resource: string;
  // Supabase Auth: it issues the tokens (`iss`) and answers who a live session belongs to.
  issuer: string;
  jwksUrl: string;
  userUrl: string;
  restUrl: string;
  // Supabase's publishable key; hosted projects ask for it, the local stack does not.
  apiKey?: string;
};

type AuthEnv = { PUBLIC_ORIGIN?: string; SUPABASE_URL?: string; AUTH_JWKS_URL?: string; SUPABASE_PUBLISHABLE_KEY?: string };

function httpUrl(name: string, value: string | undefined): URL {
  if (!value) throw new Error(`${name} is not set.`);
  const url = URL.parse(value);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) throw new Error(`${name} must be an http(s) address. Got '${value}'.`);
  return url;
}

export function readAuthConfig(env: AuthEnv): AuthConfig {
  const { publicOrigin } = readConfig(env);
  const supabase = httpUrl("SUPABASE_URL", env.SUPABASE_URL).origin;
  const issuer = `${supabase}/auth/v1`;
  return {
    resource: `${publicOrigin}/mcp`,
    issuer,
    jwksUrl: httpUrl("AUTH_JWKS_URL", env.AUTH_JWKS_URL).href,
    userUrl: `${issuer}/user`,
    restUrl: `${supabase}/rest/v1`,
    ...(env.SUPABASE_PUBLISHABLE_KEY ? { apiKey: env.SUPABASE_PUBLISHABLE_KEY } : {}),
  };
}

// Cloudflare Access in front of /admin: the team that signs (its certs at <team>/cdn-cgi/access/certs),
// the application's audience tag, and the one email Access must vouch for.
export type AccessConfig = { issuer: string; certsUrl: string; audience: string; ownerEmail: string };

type AccessEnv = { PUBLIC_ORIGIN?: string; ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string; OWNER_EMAIL?: string };

// Emails compare in ASCII lowercase only: Unicode lowercasing turns other letters into ASCII ones
// (KELVIN SIGN into "k"), so a stranger's address could match the owner's.
export const asciiLower = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

export function readAccessConfig(env: AccessEnv): AccessConfig {
  const team = httpUrl("ACCESS_TEAM_DOMAIN", env.ACCESS_TEAM_DOMAIN);
  // A local team (the tests' fake) only while sudo.food itself runs locally.
  const local =
    (team.hostname === "localhost" || team.hostname === "127.0.0.1") && new URL(readConfig(env).publicOrigin).hostname === "localhost";
  if (team.origin !== env.ACCESS_TEAM_DOMAIN || (team.protocol !== "https:" && !local)) {
    throw new Error(`ACCESS_TEAM_DOMAIN must be an https origin, such as https://<team>.cloudflareaccess.com. Got '${env.ACCESS_TEAM_DOMAIN}'.`);
  }
  if (!env.ACCESS_AUD) throw new Error("ACCESS_AUD is not set.");
  if (!env.OWNER_EMAIL) throw new Error("OWNER_EMAIL is not set.");
  return { issuer: team.origin, certsUrl: `${team.origin}/cdn-cgi/access/certs`, audience: env.ACCESS_AUD, ownerEmail: asciiLower(env.OWNER_EMAIL) };
}
