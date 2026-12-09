import { describe, expect, inject, it } from "vitest";

// The setup server backs every test that backdates a row; bad input must get an answer, not crash it.
const fixture = inject("auth");

const post = async (url: string, body: string) => {
  const res = await fetch(url, { method: "POST", body });
  await res.body?.cancel();
  return res.status;
};

describe("the test setup server", () => {
  it.each([
    ["/age", fixture.ageUrl],
    ["/photo-age", fixture.photoAgeUrl],
    ["/setting", fixture.settingUrl],
    ["/ledger", fixture.ledgerUrl],
  ])("answers 400 to a body that is not JSON on %s, and keeps serving", async (_, url) => {
    expect(await post(url, "{not json")).toBe(400);
    expect(await post(url, "null")).toBe(400);
    expect(await post(url, "{}")).toBe(400);
  });

  it.each([-1, 366, 1e9])("answers 400 to %s days", async (days) => {
    expect(await post(fixture.ageUrl, JSON.stringify({ code: "pgtap-cook-abcdef", days }))).toBe(400);
    expect(await post(fixture.photoAgeUrl, JSON.stringify({ key: `${"0".repeat(32)}.jpg`, days }))).toBe(400);
  });
});
