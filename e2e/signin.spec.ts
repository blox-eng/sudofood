import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { decodeJwt } from "jose";

const origin = "http://localhost:8787";
const stack = JSON.parse(
  execFileSync("node_modules/.bin/supabase", ["status", "-o", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
) as { API_URL: string; SECRET_KEY: string; MAILPIT_URL: string };
const authUrl = `${stack.API_URL}/auth/v1`;
const admin = { apikey: stack.SECRET_KEY, "content-type": "application/json" };
const email = `e2e-${randomBytes(4).toString("hex")}@example.test`;
const handle = `e2e_${randomBytes(4).toString("hex")}`;

async function codeFor(address: string): Promise<string> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const found: any = await (await fetch(`${stack.MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`)).json();
    const latest = found.messages?.[0];
    if (latest) {
      const message: any = await (await fetch(`${stack.MAILPIT_URL}/api/v1/message/${latest.ID}`)).json();
      const code = /\b(\d{6})\b/.exec(message.Text)?.[1];
      if (code) return code;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("No code arrived in the mail catcher.");
}

async function linkFor(address: string): Promise<string> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const found: any = await (await fetch(`${stack.MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`)).json();
    const latest = found.messages?.[0];
    if (latest) {
      const message: any = await (await fetch(`${stack.MAILPIT_URL}/api/v1/message/${latest.ID}`)).json();
      const link = /href="([^"]*\/auth\/link\?token_hash=[A-Za-z0-9_-]+)"/.exec(message.HTML)?.[1];
      if (link) return link;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("No link arrived in the mail catcher.");
}

async function turnstilePassed(page: Page) {
  await expect(page.locator('input[name="cf-turnstile-response"]')).not.toHaveValue("", { timeout: 20_000 });
}

test.afterAll(async () => {
  const { users }: { users: { id: string; email?: string }[] } = await (await fetch(`${authUrl}/admin/users?per_page=1000`, { headers: admin })).json();
  for (const user of users.filter((user) => user.email === email)) {
    await fetch(`${authUrl}/admin/users/${user.id}`, { method: "DELETE", headers: admin });
  }
});

test.describe.configure({ mode: "serial" });

test("a cook signs in with an email code, picks a handle, adds a passkey and signs in with it", async ({ page, context }) => {
  await page.goto("/auth/sign-in");
  await turnstilePassed(page);
  await page.getByLabel("email").fill(email);
  // Hold the page while the request would be on its way, to see the button's waiting state; then send.
  const form = page.locator("form").first();
  await form.evaluate((element) => element.addEventListener("submit", (event: { preventDefault(): void }) => event.preventDefault(), { once: true }));
  await page.getByRole("button", { name: "Send link and code" }).click();
  await expect(page.getByRole("button", { name: "Sending…" })).toBeDisabled();
  await form.evaluate((element: { submit(): void }) => element.submit());

  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await page.getByLabel("code").fill(await codeFor(email));
  await turnstilePassed(page);
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page.getByRole("heading", { name: "Pick a handle" })).toBeVisible();
  await page.getByLabel("handle").fill(handle);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(`${origin}/auth/account`);
  await expect(page.getByText(`handle ${handle}`)).toBeVisible();
  await expect(page.locator("body")).not.toContainText(email);

  // The account page holds the kitchen: no Turnstile, the sign-in is enough.
  await expect(page.getByText("No kitchen saved yet.")).toBeVisible();
  await page.getByRole("checkbox", { name: "Oven", exact: true }).check();
  await page.getByRole("checkbox", { name: "Deep-fry", exact: true }).check();
  await page.getByRole("button", { name: "Save kitchen" }).click();
  await expect(page).toHaveURL(`${origin}/auth/account`);
  await expect(page.getByRole("checkbox", { name: "Oven", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Deep-fry", exact: true })).toBeChecked();
  await expect(page.getByText("No kitchen saved yet.")).toHaveCount(0);

  // Chromium's virtual authenticator stands in for a phone or a security key.
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await expect(page.getByText(/added \d{4}-\d{2}-\d{2}/)).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${origin}/auth/sign-in`);
  // Supabase's captcha checks the passkey sign-in too, with the page's Turnstile token.
  await turnstilePassed(page);
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page).toHaveURL(`${origin}/auth/account`);
  await expect(page.getByText(`handle ${handle}`)).toBeVisible();
});

test("an assistant asks to cook, the cook approves, and its token works on /me until revoked", async ({ page }) => {
  // Sign in again by code: a fresh browser context.
  await page.goto("/auth/sign-in");
  await turnstilePassed(page);
  await page.getByLabel("email").fill(email);
  await page.getByRole("button", { name: "Send link and code" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await page.getByLabel("code").fill(await codeFor(email));
  await turnstilePassed(page);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${origin}/auth/account`);

  const redirectUri = "http://127.0.0.1:9/callback";
  const registered = await fetch(`${authUrl}/oauth/clients/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "E2E Assistant", redirect_uris: [redirectUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  const { client_id: clientId }: { client_id: string } = await registered.json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "e2e", resource: `${origin}/mcp` });

  // Nothing listens on the callback: the redirect itself carries the code.
  const callbackRequest = page.waitForRequest((request) => request.url().startsWith(redirectUri));
  await page.goto(`${authUrl}/oauth/authorize?${query}`);
  await expect(page.getByRole("heading", { name: "E2E Assistant wants to cook with your sudo.food account." })).toBeVisible();
  await expect(page.getByText("It will send you back to 127.0.0.1:9.")).toBeVisible();
  await expect(page.getByText("This assistant registered itself. sudo.food has not checked it.")).toBeVisible();
  await expect(page.getByText("It can read your handle, your email address and your cooks, and log cooks as you.")).toBeVisible();
  await page.getByRole("button", { name: "Approve" }).click();
  const callback = new URL((await callbackRequest).url());
  expect(callback.searchParams.get("state")).toBe("e2e");

  const code = callback.searchParams.get("code")!;
  expect(code).toBeTruthy();
  const tokens: { access_token: string } = await (
    await fetch(`${authUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }),
    })
  ).json();
  const me = await fetch(`http://api.localhost:8787/me`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
  expect(await me.json()).toEqual({ id: decodeJwt(tokens.access_token).sub, handle, level: 0, score: 0, next_score: 3, next: "3 more 👍 to level 1", limitless: false });

  await page.goto("/auth/account");
  await expect(page.getByText("E2E Assistant")).toBeVisible();
  await page.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("No assistant is connected.")).toBeVisible();
  const user = await fetch(`${authUrl}/user`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
  expect(user.ok).toBe(false);
});

test("a cook signs in by the email link where they started; another browser gets no button and is told to type the code", async ({ page, browser }) => {
  await page.goto("/auth/sign-in");
  await turnstilePassed(page);
  await page.getByLabel("email").fill(email);
  await page.getByRole("button", { name: "Send link and code" }).click();
  await expect(page.getByText("Open the link, or type the 6-digit code here. Both work once, for 1 hour.")).toBeVisible();
  const link = await linkFor(email);

  // Another browser did not start this sign-in: it is told to type the code, and has no button.
  const other = await browser.newContext();
  const elsewhere = await other.newPage();
  await elsewhere.goto(link);
  await expect(elsewhere.getByText("Signing in for Claude or ChatGPT, or on another device? Type the code from the same email in the window where you started.")).toBeVisible();
  await expect(elsewhere.getByRole("button", { name: "Sign in to sudo.food" })).toHaveCount(0);
  await other.close();

  await page.goto(link);
  await expect(page.getByText("Signing in for Claude or ChatGPT, or on another device?")).toHaveCount(0);
  await page.getByRole("button", { name: "Sign in to sudo.food" }).click();
  await expect(page).toHaveURL(`${origin}/auth/account`);
  await expect(page.getByText(`handle ${handle}`)).toBeVisible();

  // The sign-in used up this browser's binding: the same link has no button any more.
  await page.goto(link);
  await expect(page.getByRole("button", { name: "Sign in to sudo.food" })).toHaveCount(0);
});
