export type Config = { publicOrigin: string };

// http is for local runs only: localhost, and names under it such as api.localhost, which browsers
// and the system resolver send to this machine.
function readOrigin(name: string, value: string, example: string): string {
  const url = URL.parse(value);
  const local = url?.hostname === "localhost" || url?.hostname.endsWith(".localhost");
  const secure = url?.protocol === "https:" || (url?.protocol === "http:" && local);
  if (!url || !secure || url.origin !== value) {
    throw new Error(`${name} must be an https origin, such as ${example} (http only on localhost). Got '${value}'.`);
  }
  return url.origin;
}

export function readConfig(env: { PUBLIC_ORIGIN?: string }): Config {
  if (!env.PUBLIC_ORIGIN) throw new Error("PUBLIC_ORIGIN is not set.");
  return { publicOrigin: readOrigin("PUBLIC_ORIGIN", env.PUBLIC_ORIGIN, "https://sudo.food") };
}

export type Hosts = {
  // The site and sign-in.
  site: string;
  // The REST API's host: its paths start at the root.
  api: string;
  // The MCP endpoint: also the resource every MCP and REST bearer token must name in `aud`.
  mcp: string;
};

type HostEnv = { PUBLIC_ORIGIN?: string; API_URL?: string; MCP_URL?: string };

// REST always has a host of its own, at its root: API_URL, or else api. before the site's host
// (http://api.localhost:8787 beside http://localhost:8787). MCP_URL gives MCP a host of its own, at its
// root; unset, MCP stays on the site at PUBLIC_ORIGIN/mcp.
export function readHosts(env: HostEnv): Hosts {
  const site = readConfig(env).publicOrigin;
  const api = env.API_URL ? readOrigin("API_URL", env.API_URL, "https://api.sudo.food") : undefined;
  const mcp = env.MCP_URL ? readOrigin("MCP_URL", env.MCP_URL, "https://mcp.sudo.food") : undefined;
  const hosts = [site, api, mcp].filter((origin) => origin !== undefined);
  if (new Set(hosts).size !== hosts.length) throw new Error("PUBLIC_ORIGIN, API_URL and MCP_URL must be three different hosts.");
  const own = new URL(site);
  own.hostname = `api.${own.hostname}`;
  return { site, api: api ?? own.origin, mcp: mcp ?? `${site}/mcp` };
}

export type AuthConfig = {
  // The resource every MCP and REST bearer token must name in `aud`: the MCP endpoint.
  resource: string;
  // Supabase Auth: it issues the tokens (`iss`) and answers who a live session belongs to.
  issuer: string;
  jwksUrl: string;
  userUrl: string;
  restUrl: string;
  // Supabase's publishable key; hosted projects ask for it, the local stack does not.
  apiKey?: string;
};

type AuthEnv = HostEnv & { SUPABASE_URL?: string; AUTH_JWKS_URL?: string; SUPABASE_PUBLISHABLE_KEY?: string };

function httpUrl(name: string, value: string | undefined): URL {
  if (!value) throw new Error(`${name} is not set.`);
  const url = URL.parse(value);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) throw new Error(`${name} must be an http(s) address. Got '${value}'.`);
  return url;
}

export function readAuthConfig(env: AuthEnv): AuthConfig {
  const supabase = httpUrl("SUPABASE_URL", env.SUPABASE_URL).origin;
  const issuer = `${supabase}/auth/v1`;
  return {
    resource: readHosts(env).mcp,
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

// A value wrangler.jsonc leaves for go-live to fill in (docs/runbooks/go-live.md).
export const isPlaceholder = (value: string) => value.startsWith("GO-LIVE");

// Photos go live after the rest: until Storage's S3 key and its region are set, every file operation
// answers 503 photos-not-ready, and everything else works.
export const photosReady = (env: Pick<Env, "SUPABASE_S3_ACCESS_KEY_ID" | "SUPABASE_S3_SECRET_ACCESS_KEY" | "SUPABASE_S3_REGION">) =>
  Boolean(env.SUPABASE_S3_ACCESS_KEY_ID && env.SUPABASE_S3_SECRET_ACCESS_KEY) && !isPlaceholder(env.SUPABASE_S3_REGION);
