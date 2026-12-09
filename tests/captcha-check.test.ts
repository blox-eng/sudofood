import { describe, expect, it } from "vitest";
import { captchaProblem, checkCaptcha } from "../scripts/check-captcha.ts";

describe("the deploy's captcha check", () => {
  it("passes only when Supabase's captcha is on with Turnstile", () => {
    expect(captchaProblem({ security_captcha_enabled: true, security_captcha_provider: "turnstile" })).toBeUndefined();
    for (const config of [
      { security_captcha_enabled: false, security_captcha_provider: "turnstile" },
      { security_captcha_enabled: true, security_captcha_provider: "hcaptcha" },
      { security_captcha_enabled: "true", security_captcha_provider: "turnstile" },
      {},
    ]) {
      expect(captchaProblem(config), JSON.stringify(config)).toMatch(/captcha/);
    }
  });

  it("reads the project's auth settings from the Management API with the access token", async () => {
    const asked: { url: string; authorization: string | null }[] = [];
    const answer = (body: unknown, status = 200) => async (input: string | URL | Request, init?: RequestInit) => {
      asked.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      return Response.json(body, { status });
    };
    expect(await checkCaptcha("abcd", "sbp_x", answer({ security_captcha_enabled: true, security_captcha_provider: "turnstile" }))).toBeUndefined();
    expect(asked).toEqual([{ url: "https://api.supabase.com/v1/projects/abcd/config/auth", authorization: "Bearer sbp_x" }]);
    expect(await checkCaptcha("abcd", "sbp_x", answer({ security_captcha_enabled: false }))).toMatch(/captcha is off/);
    expect(await checkCaptcha("abcd", "sbp_x", answer({ message: "Unauthorized" }, 401))).toMatch(/answered 401/);
    expect(await checkCaptcha("", "sbp_x", answer({}))).toMatch(/SUPABASE_PROJECT_REF/);
  });
});
