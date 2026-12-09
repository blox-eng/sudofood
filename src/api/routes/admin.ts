// Who the owner is, as Cloudflare Access vouches for them on /admin. The Worker checks Access's token
// itself, so /admin stays shut even when no Access rule covers it.
import { createRemoteJWKSet, jwtVerify } from "jose";
import { asciiLower, readAccessConfig } from "../../config.ts";

// One cached key set per team, for the isolate's life; jose refetches on an unknown key id.
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

// A token Access signed for this application, for the owner's email. Any failure is a refusal.
export async function isOwner(env: Env, request: Request): Promise<boolean> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return false;
  try {
    const config = readAccessConfig(env);
    let keys = keySets.get(config.certsUrl);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(config.certsUrl));
      keySets.set(config.certsUrl, keys);
    }
    const { payload } = await jwtVerify(token, keys, {
      issuer: config.issuer,
      audience: config.audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
    return typeof payload.email === "string" && asciiLower(payload.email) === config.ownerEmail;
  } catch (err) {
    console.error("admin: refused an Access token", err instanceof Error ? err.message : err);
    return false;
  }
}
