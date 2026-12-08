// A fake GitHub API for the suggestion tests, run in Node by tests/auth-setup.ts. It checks the App
// JWT against the App's public key and hands out installation tokens, as GitHub does, and records
// every request it gets. Control paths (not GitHub's) let a test read the record and pick a failure.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";

export type Recorded = { method: string; path: string; authorization: string; body: string };
export type Mode = "ok" | "token-5xx" | "issue-5xx" | "issue-422" | "issue-hang";

// Text GitHub's error answers carry, so a test can show that none of it reaches the cook.
export const githubErrorText = "github-internal-detail-7d1f";

export async function fakeGitHub(repository: string) {
  const appId = "424242";
  const installationId = "777";
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const tokens = new Set<string>();
  let requests: Recorded[] = [];
  let mode: Mode = "ok";
  let issueNumber = 0;

  const send = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

  async function appJwtValid(authorization: string): Promise<boolean> {
    const jwt = /^Bearer (.+)$/.exec(authorization)?.[1];
    if (!jwt) return false;
    try {
      const { payload, protectedHeader } = await jwtVerify(jwt, publicKey, { issuer: appId, algorithms: ["RS256"] });
      // GitHub takes an App JWT that lives at most 10 minutes.
      return protectedHeader.alg === "RS256" && payload.iat !== undefined && payload.exp !== undefined && payload.exp - payload.iat <= 600;
    } catch {
      return false;
    }
  }

  async function github(req: IncomingMessage, res: ServerResponse, path: string, body: string) {
    const authorization = req.headers.authorization ?? "";
    requests.push({ method: req.method ?? "", path, authorization, body });

    if (req.method === "POST" && path === `/app/installations/${installationId}/access_tokens`) {
      if (mode === "token-5xx") return send(res, 503, { message: `Service unavailable ${githubErrorText}` });
      if (!(await appJwtValid(authorization))) return send(res, 401, { message: "A JSON web token could not be decoded" });
      // The token must ask for issues on this one repository, nothing more.
      const asked = JSON.stringify(JSON.parse(body || "{}"));
      if (asked !== JSON.stringify({ permissions: { issues: "write" }, repositories: [repository.split("/")[1]] })) {
        return send(res, 422, { message: `Unexpected token request ${asked}` });
      }
      const token = `ghs_${randomBytes(18).toString("hex")}`;
      tokens.add(token);
      return send(res, 201, { token, expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: { issues: "write" } });
    }

    if (req.method === "POST" && path === `/repos/${repository}/issues`) {
      const token = /^(?:Bearer|token) (.+)$/.exec(authorization)?.[1];
      if (!token || !tokens.has(token)) return send(res, 401, { message: "Bad credentials" });
      if (mode === "issue-5xx") return send(res, 502, { message: `Server Error ${githubErrorText} ${token}` });
      if (mode === "issue-422") return send(res, 422, { message: `Validation Failed ${githubErrorText}` });
      // Answers only after the Worker gave up waiting: the issue may well exist.
      if (mode === "issue-hang") {
        setTimeout(() => send(res, 201, { number: ++issueNumber, html_url: `https://github.com/${repository}/issues/${issueNumber}` }), 12_000);
        return;
      }
      const number = ++issueNumber;
      return send(res, 201, { number, html_url: `https://github.com/${repository}/issues/${number}` });
    }

    return send(res, 404, { message: "Not Found" });
  }

  // Answers a request when it is the fake's; false when the path is not under /github or /__github.
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = req.url ?? "";
    if (!url.startsWith("/github/") && !url.startsWith("/__github/")) return false;
    let body = "";
    for await (const chunk of req) body += chunk;
    if (url === "/__github/requests") {
      send(res, 200, requests);
    } else if (url === "/__github/reset" && req.method === "POST") {
      requests = [];
      mode = (JSON.parse(body || "{}") as { mode?: Mode }).mode ?? "ok";
      res.writeHead(204).end();
    } else {
      await github(req, res, url.slice("/github".length), body);
    }
    return true;
  }

  return { appId, installationId, privateKey: await exportPKCS8(privateKey), handle };
}
