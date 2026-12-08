// Opens an issue as the GitHub App: an App JWT signed with the App's private key (RS256), exchanged
// for an installation token that can only write issues, then the issue. The key and both tokens stay
// in this file: no error, log line or answer carries them, nor GitHub's own error words.
import { importPKCS8, SignJWT } from "jose";

export type Issue = { title: string; body: string; labels: string[] };

// issueMayExist: GitHub may have opened the issue all the same (it answered the issue request with a
// 4xx, an answer that cannot be read, or not in time, or the request failed on the way).
export class GitHubError extends Error {
  constructor(
    message: string,
    readonly issueMayExist = false,
  ) {
    super(message);
  }
}

// GitHub's longest issue title and body, in characters.
export const fitsGitHub = (issue: Issue) => issue.title.length <= 256 && issue.body.length <= 65_536;

const headers = (credential: string) => ({
  accept: "application/vnd.github+json",
  authorization: `Bearer ${credential}`,
  "content-type": "application/json",
  "user-agent": "sudofood",
  "x-github-api-version": "2022-11-28",
});

function settings(env: Env) {
  const { GITHUB_API_URL, GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_REPOSITORY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_INSTALLATION_ID || !GITHUB_APP_PRIVATE_KEY || !GITHUB_REPOSITORY) {
    throw new GitHubError("the GitHub App is not set up: GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY and GITHUB_REPOSITORY");
  }
  return { api: GITHUB_API_URL, appId: GITHUB_APP_ID, installation: GITHUB_APP_INSTALLATION_ID, key: GITHUB_APP_PRIVATE_KEY, repository: GITHUB_REPOSITORY };
}

// GitHub takes an App JWT for at most 10 minutes; issued a minute early for clock drift.
async function appJwt(appId: string, pem: string): Promise<string> {
  let key: CryptoKey;
  try {
    key = await importPKCS8(pem, "RS256");
  } catch {
    throw new GitHubError("GITHUB_APP_PRIVATE_KEY is not a PKCS#8 RSA key (BEGIN PRIVATE KEY)");
  }
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({}).setProtectedHeader({ alg: "RS256", typ: "JWT" }).setIssuer(appId).setIssuedAt(now - 60).setExpirationTime(now + 540).sign(key);
}

// A POST to GitHub. For the issue itself, only a 5xx answer means no issue was opened: GitHub may
// open one and still answer a 4xx, time out, or lose the answer on the way.
async function post(url: string, credential: string, body: unknown, step: "installation token" | "issue"): Promise<Record<string, unknown>> {
  const mayExist = step === "issue";
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: headers(credential), body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    throw new GitHubError(`${step}: GitHub did not answer (${err instanceof Error ? err.name : "error"})`, mayExist);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new GitHubError(`${step}: GitHub answered ${res.status}`, mayExist && res.status < 500);
  }
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    throw new GitHubError(`${step}: GitHub's answer could not be read`, mayExist);
  }
}

export async function openIssue(env: Env, issue: Issue): Promise<{ number: number; url: string }> {
  const { api, appId, installation, key, repository } = settings(env);
  const access = await post(
    `${api}/app/installations/${installation}/access_tokens`,
    await appJwt(appId, key),
    { permissions: { issues: "write" }, repositories: [repository.split("/")[1]] },
    "installation token",
  );
  if (typeof access.token !== "string") throw new GitHubError("installation token: GitHub's answer has no token");
  const created = await post(`${api}/repos/${repository}/issues`, access.token, issue, "issue");
  if (typeof created.number !== "number" || typeof created.html_url !== "string") {
    throw new GitHubError("issue: GitHub's answer has no issue number", true);
  }
  return { number: created.number, url: created.html_url };
}
