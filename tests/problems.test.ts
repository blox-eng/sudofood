import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

async function problem(path: string, init?: RequestInit) {
  const res = await exports.default.fetch(`http://localhost${path}`, init);
  return { status: res.status, type: res.headers.get("content-type"), body: (await res.json()) as unknown };
}

describe("an API error", () => {
  it("is an RFC 9457 Problem for an unknown recipe", async () => {
    expect(await problem("/v1/recipes/porchetto")).toEqual({
      status: 404,
      type: "application/problem+json",
      body: {
        type: "https://sudo.food/problems/not-found",
        title: "Not found",
        status: 404,
        detail: "No recipe 'porchetto'. Did you mean 'porchetta'?",
      },
    });
  });

  it("is an RFC 9457 Problem for a bad limit", async () => {
    expect(await problem("/v1/recipes?limit=101")).toEqual({
      status: 400,
      type: "application/problem+json",
      body: {
        type: "https://sudo.food/problems/bad-request",
        title: "Bad request",
        status: 400,
        detail: "limit must be a whole number from 1 to 100.",
      },
    });
  });

  it("is an RFC 9457 Problem for a write without a sign-in", async () => {
    const res = await problem("/v1/cooks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipe: "porchetta", servings: 4 }),
    });
    expect(res).toEqual({
      status: 401,
      type: "application/problem+json",
      body: {
        type: "https://sudo.food/problems/sign-in-required",
        title: "Sign in required",
        status: 401,
        detail: "This needs a sudo.food sign-in.",
      },
    });
  });
});
