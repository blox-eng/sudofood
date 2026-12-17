import { env, exports } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";
import { problem } from "./problem.ts";

async function get(path: string, headers: Record<string, string> = {}) {
  const res = await exports.default.fetch(new URL(path, "http://localhost"), { headers });
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

const fixture = inject("auth");

async function capabilities(method: string, query: string, body?: unknown) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/capabilities${query}`, {
    method,
    headers: { apikey: fixture.secretKey, "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  expect(res.ok, await res.clone().text()).toBe(true);
}

const idsOf = (body: any) => body.items.map((item: { id: string }) => item.id);

describe("techniques", () => {
  it("lists the techniques that need a core reading: the roast", async () => {
    const { body } = await get("http://api.localhost:8787/techniques?filter=needs:core-reading");
    expect(idsOf(body)).toEqual(["roast"]);
    expect(body.items[0]).toMatchObject({ name: "Roast", needs: ["dry-heat", "core-reading"], heats: true });
    expect(body.next).toBe("");
  });

  it("finds a technique by a failure symptom, and pages by name", async () => {
    const all = await get("http://api.localhost:8787/techniques?limit=100");
    const symptom = all.body.items.find((t: any) => t.failure_modes.length > 0).failure_modes[0].symptoms[0];
    expect((await get(`http://api.localhost:8787/techniques?filter=symptom:${encodeURIComponent(`"${symptom}"`)}`)).body.items.length).toBeGreaterThan(0);
    const ids: string[] = [];
    let next = "";
    do {
      const page = await get(`http://api.localhost:8787/techniques?sort=name&limit=15${next ? `&next=${next}` : ""}`);
      ids.push(...idsOf(page.body));
      next = page.body.next;
    } while (next);
    expect(ids).toHaveLength(33);
    expect(new Set(ids).size).toBe(33);
  });

  it("returns one technique, and a did-you-mean for a near miss", async () => {
    expect((await get("http://api.localhost:8787/techniques/sear")).body).toMatchObject({ id: "sear", needs: ["high-direct-heat"] });
    expect(await get("http://api.localhost:8787/techniques/seer")).toMatchObject({
      status: 404,
      body: problem(404, "not-found", "No technique 'seer'. Did you mean 'sear', 'rest' or 'soak'?"),
    });
  });

  it("is public for a minute", async () => {
    expect((await get("http://api.localhost:8787/techniques")).headers.get("cache-control")).toBe("public, max-age=60");
  });
});

describe("a technique's parameters", () => {
  const draft = (parameter: Record<string, unknown>) => ({
    name: `Parameter range ${crypto.randomUUID()}`,
    principle: "Time and weight set how far it goes.",
    parameters: { hold: { description: "How long it holds.", unit: "h", ...parameter } },
  });
  const post = (body: unknown) =>
    exports.default.fetch(
      new Request("http://api.localhost:8787/techniques", {
        method: "POST",
        headers: { authorization: `Bearer ${fixture.cookH}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  it("refuses a draft with min above max, and names the parameter", async () => {
    const refused = await post(draft({ min: 5, max: 2 }));
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { detail: string }).detail).toContain("hold");
    const accepted = await post(draft({ min: 2, max: 3 }));
    expect(accepted.status, await accepted.clone().text()).toBe(201);
    const { id } = (await accepted.json()) as { id: string };
    await fetch(`${env.SUPABASE_URL}/rest/v1/techniques?id=eq.${id}`, {
      method: "DELETE",
      headers: { apikey: fixture.secretKey },
    });
  });

  it("reads an existing technique as before", async () => {
    const heat = (await get("http://api.localhost:8787/techniques/sear")).body.parameters.heat;
    expect(heat).toMatchObject({ description: expect.any(String), values: expect.any(Array) });
    expect(heat).not.toHaveProperty("min");
    expect(heat).not.toHaveProperty("max");
  });
});

describe("equipment", () => {
  it("lists the equipment that reads a core temperature", async () => {
    expect(idsOf((await get("http://api.localhost:8787/equipment?filter=capability_ids:core-reading")).body)).toEqual(["meat-thermometer"]);
  });

  it("returns one piece of equipment", async () => {
    expect((await get("http://api.localhost:8787/equipment/cast-iron-pan")).body).toMatchObject({
      id: "cast-iron-pan",
      capability_ids: ["high-direct-heat", "direct-heat"],
    });
  });
});

describe("a technique and equipment answer by uuid", () => {
  for (const [table, id] of [["techniques", "sear"], ["equipment", "cast-iron-pan"]]) {
    it(`${table}: the uuid answers the same row as the slug`, async () => {
      const bySlug = await get(`http://api.localhost:8787/${table}/${id}`);
      expect(bySlug.body.uuid).toMatch(/^[0-9a-f-]{36}$/);
      const byUuid = await get(`http://api.localhost:8787/${table}/${bySlug.body.uuid}`);
      expect(byUuid.status).toBe(200);
      expect(byUuid.body).toEqual(bySlug.body);
    });
  }
});

describe("ingredients answer their Open Food Facts codes", () => {
  const credit = "Open Food Facts codes © Open Food Facts contributors, ODbL";

  it("egg answers its category and its grades' labels, with the credit", async () => {
    const { body } = await get("http://api.localhost:8787/ingredients?filter=id:egg");
    expect(body.items[0].codes).toContain("en:eggs");
    expect(body.items[0].grade_codes["free-range"]).toContain("en:free-range");
    expect(body.items[0].credit).toBe(credit);
  });

  it("pork's free-range grade is the same label as egg's", async () => {
    const { body } = await get("http://api.localhost:8787/ingredients?filter=id:pork");
    expect(body.items[0].grade_codes["free-range"]).toEqual(["en:free-range"]);
  });

  it("a kind with no code answers an empty list and no credit", async () => {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/ingredients`, {
      method: "POST",
      headers: { apikey: fixture.secretKey, "content-type": "application/json" },
      body: JSON.stringify({ id: "codeless-truffle", name: "Truffle" }),
    });
    expect(res.ok, await res.clone().text()).toBe(true);
    try {
      const { body } = await get("http://api.localhost:8787/ingredients?filter=id:codeless-truffle");
      expect(body.items[0]).toMatchObject({ codes: [], grade_codes: {} });
      expect(body.items[0]).not.toHaveProperty("credit");
    } finally {
      await fetch(`${env.SUPABASE_URL}/rest/v1/ingredients?id=eq.codeless-truffle`, { method: "DELETE", headers: { apikey: fixture.secretKey } });
    }
  });
});

describe("capabilities and ingredients", () => {
  it("lists every capability with what a cook asks for", async () => {
    const { body } = await get("http://api.localhost:8787/capabilities");
    expect(body.items).toHaveLength(14);
    expect(body.items).toContainEqual(expect.objectContaining({ id: "core-reading", ask: "a meat thermometer" }));
  });

  it("goes on after the last item sent, so a row added before it never repeats one", async () => {
    const first = await get("http://api.localhost:8787/capabilities?limit=3");
    await capabilities("POST", "", { id: "aaa-page-probe", name: "Probe", ask: "a probe" });
    try {
      const rest = await get(`http://api.localhost:8787/capabilities?limit=3&next=${first.body.next}`);
      const seen = [...idsOf(first.body), ...idsOf(rest.body)];
      expect(seen).toHaveLength(6);
      expect(new Set(seen).size).toBe(6);
      expect(seen).not.toContain("aaa-page-probe");
    } finally {
      await capabilities("DELETE", "?id=eq.aaa-page-probe");
    }
  });

  it("lists the ingredients with their grades", async () => {
    const { body } = await get("http://api.localhost:8787/ingredients?filter=id:egg");
    expect(body.items).toEqual([expect.objectContaining({ id: "egg", grade_scale: expect.arrayContaining(["free-range"]) })]);
  });
});

describe("every catalog list", () => {
  const lists = [
    { list: "techniques", word: "sear", id: "sear" },
    { list: "equipment", word: "thermometer", id: "meat-thermometer" },
    { list: "capabilities", word: "core", id: "core-reading" },
    { list: "ingredients", word: "potato", id: "potato" },
  ];

  it.each(lists)("answers a stranger's filter on drafts of $list with an empty list", async ({ list }) => {
    expect(await get(`http://api.localhost:8787/${list}?filter=status:draft`)).toMatchObject({ status: 200, body: { items: [], next: "" } });
  });

  it.each(lists)("finds $id in $list by a bare word of its name", async ({ list, word, id }) => {
    const { status, body } = await get(`http://api.localhost:8787/${list}?filter=${word}`);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(idsOf(body)).toContain(id);
  });
});

describe("the edge cache", () => {
  it("tells caches that a read depends on its sign-in", async () => {
    expect((await get("http://api.localhost:8787/techniques?filter=id:roast")).headers.get("vary")).toMatch(/authorization/i);
    expect((await get("http://api.localhost:8787/techniques?filter=id:roast", { authorization: `Bearer ${fixture.cookA}` })).headers.get("vary")).toMatch(
      /authorization/i,
    );
  });

  const signedIn = { authorization: `Bearer ${fixture.cookA}` };
  const names = (body: any) => body.items.map((item: { name: string }) => item.name);

  it("serves an anonymous read again from the cache for a minute, and never a signed-in one", async () => {
    await capabilities("POST", "", { id: "aaa-cache-probe", name: "Before", ask: "a probe" });
    try {
      const path = "http://api.localhost:8787/capabilities?filter=id:aaa-cache-probe";
      const signedInFirst = "http://api.localhost:8787/capabilities?filter=id:aaa-cache-probe&limit=5";
      expect(names((await get(signedInFirst, signedIn)).body)).toEqual(["Before"]);
      const first = await get(path);
      expect(first.headers.get("x-cache")).toBeNull();
      expect(names(first.body)).toEqual(["Before"]);

      await capabilities("PATCH", "?id=eq.aaa-cache-probe", { name: "After" });
      const again = await get(path);
      expect(again.headers.get("x-cache")).toBe("hit");
      expect(again.headers.get("cache-control")).toBe("public, max-age=60");
      expect(names(again.body)).toEqual(["Before"]);

      const mine = await get(path, signedIn);
      expect(mine.headers.get("x-cache")).toBeNull();
      expect(mine.headers.get("cache-control")).toBe("private, no-store");
      expect(names(mine.body)).toEqual(["After"]);
      const afterSignedIn = await get(signedInFirst);
      expect(afterSignedIn.headers.get("x-cache")).toBeNull();
      expect(names(afterSignedIn.body)).toEqual(["After"]);
    } finally {
      await capabilities("DELETE", "?id=eq.aaa-cache-probe");
    }
  });
});
