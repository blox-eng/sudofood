// Global setup for the auth tests, run in Node before the Workers runtime starts.
// It signs real cooks in on the local Supabase stack and serves a test JWKS: the stack's own keys
// plus a test key, so a hostile token signed with the test key fails only on the claim under test.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, importJWK, SignJWT, type JWK } from "jose";
import type { TestProject } from "vitest/node";
import { progressiveJpeg } from "./fixtures/images.ts";

const resource = "http://localhost:8787/mcp";

type Stack = {
  API_URL: string;
  SERVICE_ROLE_KEY: string;
  SECRET_KEY: string;
  PUBLISHABLE_KEY: string;
  MAILPIT_URL: string;
  DB_URL: string;
  S3_PROTOCOL_ACCESS_KEY_ID: string;
  S3_PROTOCOL_ACCESS_KEY_SECRET: string;
};

export type AuthFixture = {
  issuer: string;
  stackJwksUrl: string;
  testJwksUrl: string;
  testKey: JWK;
  // Tokens for the MCP resource, signed with the stack's key on real sessions.
  cookA: string;
  cookB: string;
  // Cook C, for the MCP resource of a deploy with its own MCP host, and its handle (tests/hosts.test.ts).
  handleC: string;
  cookCMcpHost: string;
  revocable: string;
  // The same sessions' first-party tokens, as the stack issued them (aud ["authenticated"]).
  cookAFirstParty: string;
  revocableFirstParty: string;
  handleA: string;
  // Cooks with handles that only tests/api-cooks.test.ts starts cooks as: D for the cook's life, E
  // for the hourly start limit, F for what a cook's words and the edge do, so each count is the
  // file's own.
  cookD: string;
  handleD: string;
  cookE: string;
  cookF: string;
  // A cook with a handle that only tests/api-observations.test.ts starts cooks as, and its first-party
  // token for that file's own writes straight to the database, so they draw on no other file's daily drafts.
  cookG: string;
  cookGFirstParty: string;
  // A cook with a handle that only tests/reference.test.ts starts cooks as.
  cookH: string;
  // A cook with a handle that only tests/api-attachments.test.ts uploads as, and its first-party
  // token, which writes drafts straight through PostgREST.
  cookI: string;
  cookIFirstParty: string;
  // A cook with a handle that only tests/photos.test.ts starts cooks and adds photos as.
  cookJ: string;
  // A cook with a handle that only tests/drafts.test.ts writes drafts and starts cooks as, for the
  // daily draft limit, and its first-party token, which calls PostgREST itself.
  cookK: string;
  cookKFirstParty: string;
  // A cook with a handle that only tests/admin.test.ts writes drafts and starts cooks as.
  cookL: string;
  // A cook with a handle that only tests/drafts.test.ts spends the daily draft limit and reports as.
  cookM: string;
  // A second author for tests/admin.test.ts: drafts of another cook's that a recipe of cook L names.
  cookN: string;
  // A cook with a handle that only tests/not-implemented.test.ts saves a kitchen and starts cooks as.
  cookO: string;
  // A cook with a handle that only tests/mcp-cook.test.ts starts cooks and uploads as.
  cookP: string;
  // A cook with a handle that only tests/daily-pools.test.ts writes as, while it fills each pool.
  cookQ: string;
  // An author's first-party token for tests/admin.test.ts: drafts written straight through PostgREST,
  // past the API's checks, that the owner's publish must refuse.
  cookRFirstParty: string;
  // A second cook that tests/api-attachments.test.ts uploads as, as an account takes 20 files a day.
  cookS: string;
  // A cook with a handle that only tests/owner.test.ts writes drafts and finishes cooks as.
  cookT: string;
  // A cook with a handle that only tests/activity.test.ts calls tools as, and whose activity it reads.
  cookU: string;
  // A cook whose per-minute reads only tests/activity.test.ts uses up.
  cookV: string;
  // A cook with a handle that only tests/mcp-read.test.ts starts cooks as.
  cookW: string;
  // A cook with a handle that only tests/api-cooks.test.ts replaces ingredients as: its kitchen holds a pantry.
  cookX: string;
  // A cook with a handle that only tests/owner.test.ts suggests swaps and writes recipe copies as.
  cookY: string;
  // A cook with a handle that only tests/api-recipes.test.ts writes a live recipe as, up to its daily drafts.
  cookZ: string;
  // The owner: an account whose email is access.ownerEmail, the Worker's OWNER_EMAIL, and its token
  // for the MCP resource (tests/owner.test.ts).
  owner: string;
  // The setup server: publishes a recipe version, and removes it again (tests/api-cooks.test.ts),
  // backdates a stored file (tests/cron.test.ts), sets a limit, answering its value before, and
  // answers the bytes downloaded from Storage today, for everyone or one account (tests/daily-pools.test.ts).
  setupUrl: string;
  // Three cooks with handles that only tests/limits.test.ts reads as, so their per-minute counts are its own.
  limitCooks: string[];
  // Accounts of their own for the staircase: grants and levels change their caps.
  grantCooks: string[];
  // Accounts of their own that publish recipes: each has 10 drafts a day.
  publishCooks: string[];
  // Accounts of their own for the vote: one writes a recipe, the other cooks and votes on it.
  voteCooks: string[];
  // Accounts of their own for tests/variations.test.ts: A cooks and saves, B reads and cooks A's variation,
  // C fills its day's drafts, so A's day stays its own, D saves the drafts a race or a late write leaves, and
  // E cooks the spec's done-when lines on a day of drafts of its own, and G writes variations from scratch.
  variationCooks: string[];
  // Accounts of their own for tests/staircase.test.ts: an author, two voters, one at level 0, one limitless.
  staircaseCooks: string[];
  // Accounts of their own for tests/author-words.test.ts: an author with hostile ids, and a cook of it with a kitchen of its own.
  authorWordsCooks: string[];
  // Accounts of their own for tests/photo-words.test.ts: an author with a step photo, and a cook of that recipe.
  photoPlaceCooks: string[];
  // Accounts of their own for tests/add-photo.test.ts: a cook who stores photos on their recipes, a stranger to them, a keeper of the photos already there, and a cook who stores photos on their cooks.
  addPhotoCooks: string[];
  // Accounts of their own for tests/mcp-add-photo.test.ts: a cook who adds photos over MCP, and an author whose recipe that cook cooks.
  mcpAddPhotoCooks: string[];
  // Accounts of their own for tests/mcp-what-changed.test.ts: a cook who saves variations over MCP, and an author whose recipes that cook cooks.
  whatChangedCooks: string[];
  // Accounts of their own for tests/finish-variation.test.ts: an author, three cooks who finish changed cooks,
  // one whose day of drafts is spent, and two who finish over MCP.
  finishCooks: string[];
  // Accounts of their own for tests/mcp-form-expiry.test.ts: an author asked to publish, and another account that echoes the form.
  formExpiryCooks: string[];
  // Accounts of their own for tests/mcp-jobs.test.ts: a cook with a kitchen, a cook without one, and a cook whose writes the file tests.
  jobsCooks: string[];
  // Accounts of their own for tests/photo-link-many.test.ts: a cook whose upload link it is, a stranger to it,
  // the author of the recipe pages, whose uploads count apart from the first cook's day, and the author of
  // recipes that are full or changed. session is the
  // browser's sign-in (the page's cookie); api is the same account's token for the API.
  photoLinkCooks: { session: string; api: string }[];
  // The rate limits in the stack's private.settings, by key (limit_handle_per_day, ...).
  limits: Record<string, number>;
  // The stack's secret key (the Worker's privileged client) and its mail catcher.
  secretKey: string;
  publishableKey: string;
  mailUrl: string;
  // The stack's Storage S3 keys, which the Worker signs file addresses with.
  s3: { accessKeyId: string; secretAccessKey: string };
  // Cloudflare Access, faked: the team's address (its certs are served under it), the application's
  // audience, the owner's address and the private key that signs the team's tokens (tests/admin.test.ts).
  access: { teamDomain: string; aud: string; ownerEmail: string; key: JWK };
};

declare module "vitest" {
  interface ProvidedContext {
    auth: AuthFixture;
    // READ_LIMIT's per-minute limit in tests (vitest.config.ts).
    readsPerMinute: number;
    // ASSET_LIMIT's, the same way.
    assetsPerMinute: number;
    anonReadsPerMinute: number;
    // COOK_LIMIT's: a cook's or the owner's tool calls.
    cooksPerMinute: number;
  }
}

export function stack(): Stack {
  execFileSync("sh", ["scripts/db-start.sh"], { stdio: "inherit" });
  const out = execFileSync("node_modules/.bin/supabase", ["status", "-o", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(out) as Stack;
}

async function call(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${new URL(url).pathname} answered ${res.status}`);
  const text = await res.text();
  return text ? JSON.parse(text) : undefined;
}

// The local stack's address and the keys scripts/seed-library-photos.ts takes from its environment.
export function seedEnv({ API_URL, SECRET_KEY, S3_PROTOCOL_ACCESS_KEY_ID, S3_PROTOCOL_ACCESS_KEY_SECRET } = stack()) {
  return {
    SUPABASE_URL: API_URL,
    SUPABASE_SECRET_KEY: SECRET_KEY,
    SUPABASE_S3_ACCESS_KEY_ID: S3_PROTOCOL_ACCESS_KEY_ID,
    SUPABASE_S3_SECRET_ACCESS_KEY: S3_PROTOCOL_ACCESS_KEY_SECRET,
  };
}

export const seedLibraryPhotos = (env: ReturnType<typeof seedEnv> & { LIBRARY_PHOTOS?: string }) =>
  execFileSync("pnpm", ["-s", "seed:photos"], { env: { ...process.env, ...env }, stdio: "inherit" });

// The library holds no photos of its own, so the tests seed a folder laid out as library/photos would be:
// covers, a porchetta step photo, and a carbonara step photo on the step that asks its checkpoint question.
export function fixturePhotos(): string {
  const dir = mkdtempSync(join(tmpdir(), "sudofood-library-photos-"));
  const folders = { calamari: ["cover.jpg"], carbonara: ["cover.jpg", "7.jpg"], doner: ["cover.jpg"], porchetta: ["cover.jpg", "1.jpg"] };
  for (const [recipe, files] of Object.entries(folders)) {
    mkdirSync(join(dir, recipe));
    for (const file of files) writeFileSync(join(dir, recipe, file), progressiveJpeg);
  }
  return dir;
}

export default async function setup(project: TestProject) {
  // Photos for the library's recipes, as the deploy uploads the library's own after the migrations.
  // One project uploads them, so two runs never race for the same file.
  const local = stack();
  if (project.name === "workers") seedLibraryPhotos({ ...seedEnv(local), LIBRARY_PHOTOS: fixturePhotos() });
  const { API_URL, SERVICE_ROLE_KEY, SECRET_KEY, PUBLISHABLE_KEY, MAILPIT_URL, DB_URL, S3_PROTOCOL_ACCESS_KEY_ID, S3_PROTOCOL_ACCESS_KEY_SECRET } = local;
  const auth = `${API_URL}/auth/v1`;
  const admin = { apikey: SERVICE_ROLE_KEY, authorization: `Bearer ${SERVICE_ROLE_KEY}`, "content-type": "application/json" };
  const userIds: string[] = [];

  async function newCook(email = `cook-${randomBytes(6).toString("hex")}@example.test`): Promise<string> {
    const user = await call(`${auth}/admin/users`, { method: "POST", headers: admin, body: JSON.stringify({ email, email_confirm: true }) });
    userIds.push(user.id);
    return email;
  }

  // A session the way a cook gets one: an email code, verified.
  async function signIn(email: string): Promise<string> {
    const link = await call(`${auth}/admin/generate_link`, { method: "POST", headers: admin, body: JSON.stringify({ type: "magiclink", email }) });
    const session = await call(`${auth}/verify`, {
      method: "POST",
      headers: { apikey: PUBLISHABLE_KEY, "content-type": "application/json" },
      body: JSON.stringify({ type: "magiclink", token_hash: link.hashed_token }),
    });
    return session.access_token;
  }

  // A stack started from another checkout signs with its own key, and the tokens below would not verify.
  const otherKey = "The running local Supabase stack uses another signing key. Run `pnpm db:stop`, then try again.";
  const stackKeys = JSON.parse(readFileSync("supabase/signing_keys.json", "utf8")) as JWK[];
  const stackJwksUrl = `${auth}/.well-known/jwks.json`;
  const { keys } = (await call(stackJwksUrl, {})) as { keys: JWK[] };
  if (keys.length === 0 || !keys.every((key) => stackKeys.some((local) => local.kid === key.kid))) throw new Error(otherKey);

  // What the access-token hook issues to an OAuth client: the same claims with aud = the MCP resource.
  // The stored key says key_ops ["verify"]; importing it to sign needs those dropped.
  const signingOnly = ({ key_ops, use, ext, ...key }: JWK) => key;
  async function forResource(firstParty: string, audience = resource): Promise<string> {
    const { kid, alg } = decodeProtectedHeader(firstParty);
    const jwk = stackKeys.find((key) => key.kid === kid);
    if (!jwk || !alg) throw new Error(otherKey);
    return new SignJWT({ ...decodeJwt(firstParty), aud: audience })
      .setProtectedHeader({ alg, kid, typ: "JWT" })
      .sign(await importJWK(signingOnly(jwk), alg));
  }

  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const testKid = `test-${randomBytes(4).toString("hex")}`;
  const testPublic = { ...(await exportJWK(publicKey)), kid: testKid, alg: "ES256", use: "sig" };
  const jwks = JSON.stringify({ keys: [...keys, testPublic] });

  // Access signs with RS256; its certs live at <team domain>/cdn-cgi/access/certs.
  const accessKeys = await generateKeyPair("RS256", { extractable: true });
  const accessKid = `access-${randomBytes(4).toString("hex")}`;
  const accessCerts = JSON.stringify({ keys: [{ ...(await exportJWK(accessKeys.publicKey)), kid: accessKid, alg: "RS256", use: "sig" }] });

  // Publishing runs only inside private.publish_version, which no API role reaches in tests, and a
  // published version is removed only with its triggers off: the stack's database user does both.
  const versionSql = (recipe: string, version: number, sql: string) =>
    execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-v", `recipe=${recipe}`, "-v", `version=${version}`], {
      input: sql,
      stdio: ["pipe", "ignore", "inherit"],
    });
  const publish = `select private.publish_version(:'recipe', :'version',
      private.content_sha256(jsonb_build_object('title', r.title, 'attachment_ids', r.attachment_ids, 'body', v.body)), :'recipe')
    from public.recipes r join public.recipe_versions v on v.recipe_id = r.id where r.id = :'recipe' and v.version = :'version';`;
  const remove = `begin;
    set local session_replication_role = replica;
    delete from public.recipe_versions where recipe_id = :'recipe' and version = :'version';
    update public.recipes r set current_version = (select max(v.version) from public.recipe_versions v
      where v.recipe_id = r.id and v.status = 'published') where r.id = :'recipe';
    commit;`;
  // Storage stamps an object when it lands; the cron test backdates one through the database.
  const backdate = `update storage.objects set created_at = now() - make_interval(mins => :'minutes'::int)
    where bucket_id = 'attachments' and name = :'name';`;
  const setLimit = `update private.settings s set value = :'value' from private.settings before
    where s.key = :'key' and before.key = s.key returning before.value;`;
  // A cook at today's cap of new links (0029): as many link rows in the ledger as the cap.
  const upVotes = `select set_config('setup.id', 'voted-' || substr(md5(random()::text), 1, 10), false);
create temp table voted as select current_setting('setup.id') || '-' || n as id from generate_series(1, :n) n;
insert into public.recipes (id, title, status, author_id) select id, 'Voted', 'published', :'author' from voted;
insert into public.recipe_versions (recipe_id, version, status, body) select id, 1, 'published',
  '{"title": "Voted", "base_servings": 2, "main": "salmon", "level": "easy", "total_minutes": 20, "ingredients": [], "steps": []}' from voted;
update public.recipes set current_version = 1 where id in (select id from voted);
-- The voter's done cooks are history, not new writes: the hourly cook cap would stop the setup at 20.
set session_replication_role = replica;
insert into public.cooks (id, user_id, handle, recipe_id, version, servings, body, status)
  select gen_random_uuid(), :'voter', 'voter', id, 1, 2, '{"steps": []}', 'done' from voted;
set session_replication_role = default;
update public.cooks set vote = 'up' where recipe_id in (select id from voted);
select current_setting('setup.id');`;
  const dropVoted = `begin;
    set local session_replication_role = replica;
    delete from public.cooks where recipe_id like 'voted-%' or recipe_id like 'selfpub-%';
    delete from public.recipe_versions where recipe_id like 'voted-%' or recipe_id like 'selfpub-%';
    delete from public.recipes where id like 'voted-%' or id like 'selfpub-%';
    commit;`;
  // n confirmed uploads of one account, as history: its 20 files a day would stop a test of a recipe's 50 photos.
  const confirmedUploads = `begin;
    set local session_replication_role = replica;
    insert into public.attachments (user_id, status, content_type, bytes)
      select :'user'::uuid, 'uploaded', 'image/jpeg', 1 from generate_series(1, :n) returning id;
    commit;`;
  // Today's writes of a kind for one account, as if it had made them (tests/staircase.test.ts).
  const addWrites = `insert into private.write_ledger (user_id, kind, at) select :'user'::uuid, :'kind', now() from generate_series(1, :n);`;
  const fillLinks = `insert into private.write_ledger (user_id, kind, at)
    select :'user'::uuid, 'link', now() from generate_series(1, private.setting('limit_link_per_day'));`;
  const downloadedToday = `select coalesce(sum(bytes), 0) from private.write_ledger
    where kind = 'download' and at >= private.since_midnight() and (:'user' = '' or user_id = nullif(:'user', '')::uuid);`;
  // The activity record is private and only the Worker writes it; the upkeep test backdates one account's rows.
  const backdateActivity = `update private.mcp_activity set at = now() - make_interval(days => :'days'::int) where user_id = :'user'::uuid;`;
  const server: Server = createServer((req, res) => {
    if (req.url === "/cdn-cgi/access/certs") return res.writeHead(200, { "content-type": "application/json" }).end(accessCerts);
    const aged = /^\/objects\/((?:uploads|files)\/[0-9a-f-]{36})\/age\/([0-9]{1,4})$/.exec(req.url ?? "");
    if (aged && req.method === "POST") {
      try {
        execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-v", `name=${aged[1]}`, "-v", `minutes=${aged[2]}`], {
          input: backdate,
          stdio: ["pipe", "ignore", "inherit"],
        });
        return res.writeHead(204).end();
      } catch {
        return res.writeHead(500).end();
      }
    }
    const activity = /^\/activity\/([0-9a-f-]{36})\/age\/([0-9]{1,4})$/.exec(req.url ?? "");
    if (activity && req.method === "POST") {
      try {
        execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-v", `user=${activity[1]}`, "-v", `days=${activity[2]}`], {
          input: backdateActivity,
          stdio: ["pipe", "ignore", "inherit"],
        });
        return res.writeHead(204).end();
      } catch {
        return res.writeHead(500).end();
      }
    }
    const uploads = /^\/attachments\/([0-9a-f-]{36})\/([0-9]{1,2})$/.exec(req.url ?? "");
    if (uploads && req.method === "POST") {
      try {
        const ids = execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-Atq", "-v", `user=${uploads[1]}`, "-v", `n=${uploads[2]}`], {
          input: confirmedUploads,
          encoding: "utf8",
        });
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ids.trim().split("\n").filter((id) => /^[0-9a-f-]{36}$/.test(id))));
      } catch {
        return res.writeHead(500).end();
      }
    }
    const limit = /^\/settings\/(limit_[a-z_]+)\/([0-9]{1,10})$/.exec(req.url ?? "");
    if (limit && req.method === "POST") {
      try {
        const before = execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-Atq", "-v", `key=${limit[1]}`, "-v", `value=${limit[2]}`], {
          input: setLimit,
          encoding: "utf8",
        });
        if (before.trim() === "") return res.writeHead(404).end();
        return res.writeHead(200, { "content-type": "text/plain" }).end(before.trim());
      } catch {
        return res.writeHead(500).end();
      }
    }
    // n published recipes by one account, each with one 👍 from another account's done cook: score 2n.
    const votes = /^\/votes\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/([0-9]{1,2})$/.exec(req.url ?? "");
    if (votes && req.method === "POST") {
      try {
        const recipe = execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-Atq", "-v", `author=${votes[1]}`, "-v", `voter=${votes[2]}`, "-v", `n=${votes[3]}`], {
          input: upVotes,
          encoding: "utf8",
        });
        return res.writeHead(200, { "content-type": "text/plain" }).end(recipe.trim().split("\n").at(-1));
      } catch {
        return res.writeHead(500).end();
      }
    }
    // How many writes of a kind an account made today, as the daily caps count them.
    const writes = /^\/ledger\/([0-9a-f-]{36})\/([a-z]+)$/.exec(req.url ?? "");
    if (writes && req.method === "GET") {
      try {
        const count = execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-Atq", "-v", `user=${writes[1]}`, "-v", `kind=${writes[2]}`], {
          input: "select count(*) from private.write_ledger where user_id = :'user'::uuid and kind = :'kind' and at >= private.since_midnight()",
          encoding: "utf8",
        });
        return res.writeHead(200, { "content-type": "text/plain" }).end(count.trim());
      } catch {
        return res.writeHead(500).end();
      }
    }
    const added = /^\/ledger\/([0-9a-f-]{36})\/([a-z]+)\/([0-9]{1,3})$/.exec(req.url ?? "");
    if (added && req.method === "POST") {
      try {
        execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-q", "-v", `user=${added[1]}`, "-v", `kind=${added[2]}`, "-v", `n=${added[3]}`], {
          input: addWrites,
          stdio: ["pipe", "ignore", "inherit"],
        });
        return res.writeHead(204).end();
      } catch {
        return res.writeHead(500).end();
      }
    }
    // How many signed-in writes of a kind everyone made today, as the daily pools count them.
    const pool = /^\/ledger\/everyone\/([a-z]+)$/.exec(req.url ?? "");
    if (pool && req.method === "GET") {
      try {
        const count = execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-Atq", "-v", `kind=${pool[1]}`], {
          input: "select count(*) from private.write_ledger where user_id is not null and kind = :'kind' and at >= private.since_midnight()",
          encoding: "utf8",
        });
        return res.writeHead(200, { "content-type": "text/plain" }).end(count.trim());
      } catch {
        return res.writeHead(500).end();
      }
    }
    const held = /^\/grants\/([0-9a-f-]{36})$/.exec(req.url ?? "");
    if (held && req.method === "GET") {
      try {
        const kinds = execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-Atq", "-v", `user=${held[1]}`], {
          input: "select coalesce(string_agg(kind, ',' order by kind), '') from private.grants where user_id = :'user'::uuid",
          encoding: "utf8",
        });
        return res.writeHead(200, { "content-type": "text/plain" }).end(kinds.trim());
      } catch {
        return res.writeHead(500).end();
      }
    }
    // A grant, as the owner's tools make it: POST adds, DELETE removes.
    const grant = /^\/grants\/([0-9a-f-]{36})\/(limitless|pool_pass)$/.exec(req.url ?? "");
    if (grant && (req.method === "POST" || req.method === "DELETE")) {
      const fn = req.method === "POST" ? "admin_add_grant" : "admin_remove_grant";
      try {
        const answer = execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-Atq", "-v", `user=${grant[1]}`, "-v", `kind=${grant[2]}`], {
          input: `select public.${fn}(:'user'::uuid, :'kind')`,
          encoding: "utf8",
        });
        return res.writeHead(200, { "content-type": "text/plain" }).end(answer.trim());
      } catch {
        return res.writeHead(500).end();
      }
    }
    const links = /^\/ledger\/link\/([0-9a-f-]{36})$/.exec(req.url ?? "");
    if (links && req.method === "POST") {
      try {
        execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-Atq", "-v", `user=${links[1]}`], { input: fillLinks, stdio: ["pipe", "ignore", "inherit"] });
        return res.writeHead(204).end();
      } catch {
        return res.writeHead(500).end();
      }
    }
    const ledger = /^\/ledger\/download(?:\/([0-9a-f-]{36}))?$/.exec(req.url ?? "");
    if (ledger && req.method === "GET") {
      try {
        const total = execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-Atq", "-v", `user=${ledger[1] ?? ""}`], { input: downloadedToday, encoding: "utf8" });
        return res.writeHead(200, { "content-type": "text/plain" }).end(total.trim());
      } catch {
        return res.writeHead(500).end();
      }
    }
    const version = /^\/versions\/([a-z0-9-]+)\/([0-9]+)(\/publish)?$/.exec(req.url ?? "");
    const job = version && (req.method === "POST" && version[3] ? publish : req.method === "DELETE" && !version[3] ? remove : undefined);
    if (version && job) {
      try {
        versionSql(version[1]!, Number(version[2]), job);
        return res.writeHead(204).end();
      } catch {
        return res.writeHead(500).end();
      }
    }
    res.writeHead(200, { "content-type": "application/json" }).end(jwks);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const cleanUp = async () => {
    for (const id of userIds) await call(`${auth}/admin/users/${id}`, { method: "DELETE", headers: admin });
    // The recipes /votes made outlive their authors; the database tests count the published ones.
    execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-q"], { input: dropVoted, stdio: ["pipe", "ignore", "inherit"] });
  };

  // Vitest skips the teardown when setup throws, so a failed setup removes its own cooks.
  try {
    const emailA = await newCook();
    const emailB = await newCook();
    const cookAFirstParty = await signIn(emailA);
    const revocableFirstParty = await signIn(emailA);
    const cookBFirstParty = await signIn(emailB);
    const cookCFirstParty = await signIn(await newCook());

    const handleA = `cook-${randomBytes(3).toString("hex")}`;
    await call(`${API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${cookAFirstParty}`, "content-type": "application/json" },
      body: JSON.stringify({ handle: handleA }),
    });
    const handleC = `cook-c-${randomBytes(2).toString("hex")}`;
    await call(`${API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${cookCFirstParty}`, "content-type": "application/json" },
      body: JSON.stringify({ handle: handleC }),
    });

    const limitCooks: string[] = [];
    for (let i = 0; i < 3; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `limits-${randomBytes(3).toString("hex")}` }),
      });
      limitCooks.push(await forResource(firstParty));
    }
    const grantCooks: string[] = [];
    for (let i = 0; i < 3; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `grants-${randomBytes(3).toString("hex")}` }),
      });
      grantCooks.push(await forResource(firstParty));
    }
    const publishCooks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `publish-${randomBytes(3).toString("hex")}` }),
      });
      publishCooks.push(await forResource(firstParty));
    }
    const voteCooks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `vote-${randomBytes(3).toString("hex")}` }),
      });
      voteCooks.push(await forResource(firstParty));
    }
    const variationCooks: string[] = [];
    for (let i = 0; i < 7; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `variation-${randomBytes(3).toString("hex")}` }),
      });
      variationCooks.push(await forResource(firstParty));
    }
    const staircaseCooks: string[] = [];
    for (let i = 0; i < 5; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `stair-${randomBytes(3).toString("hex")}` }),
      });
      staircaseCooks.push(await forResource(firstParty));
    }
    const authorWordsCooks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `words-${randomBytes(3).toString("hex")}` }),
      });
      authorWordsCooks.push(await forResource(firstParty));
    }
    const photoPlaceCooks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `place-${randomBytes(3).toString("hex")}` }),
      });
      photoPlaceCooks.push(await forResource(firstParty));
    }
    const addPhotoCooks: string[] = [];
    for (let i = 0; i < 4; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `adds-${randomBytes(3).toString("hex")}` }),
      });
      addPhotoCooks.push(await forResource(firstParty));
    }
    const mcpAddPhotoCooks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `mcp-adds-${randomBytes(3).toString("hex")}` }),
      });
      mcpAddPhotoCooks.push(await forResource(firstParty));
    }
    const whatChangedCooks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `changed-${randomBytes(3).toString("hex")}` }),
      });
      whatChangedCooks.push(await forResource(firstParty));
    }
    const finishCooks: string[] = [];
    for (let i = 0; i < 7; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `finish-${randomBytes(3).toString("hex")}` }),
      });
      finishCooks.push(await forResource(firstParty));
    }
    const formExpiryCooks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `expiry-${randomBytes(3).toString("hex")}` }),
      });
      formExpiryCooks.push(await forResource(firstParty));
    }
    const jobsCooks: string[] = [];
    for (let i = 0; i < 3; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `jobs-${randomBytes(3).toString("hex")}` }),
      });
      jobsCooks.push(await forResource(firstParty));
    }
    const photoLinkCooks: { session: string; api: string }[] = [];
    for (let i = 0; i < 4; i++) {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle: `link-${randomBytes(3).toString("hex")}` }),
      });
      photoLinkCooks.push({ session: firstParty, api: await forResource(firstParty) });
    }
    const firstPartyWithHandle = async (handle: string) => {
      const firstParty = await signIn(await newCook());
      await call(`${API_URL}/rest/v1/profiles`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${firstParty}`, "content-type": "application/json" },
        body: JSON.stringify({ handle }),
      });
      return firstParty;
    };
    const withHandle = async (handle: string) => forResource(await firstPartyWithHandle(handle));
    const handleD = `cook-d-${randomBytes(2).toString("hex")}`;
    const cookD = await withHandle(handleD);
    const cookE = await withHandle(`cook-e-${randomBytes(2).toString("hex")}`);
    const cookF = await withHandle(`cook-f-${randomBytes(2).toString("hex")}`);
    const cookGFirstParty = await firstPartyWithHandle(`cook-g-${randomBytes(2).toString("hex")}`);
    const cookH = await withHandle(`cook-h-${randomBytes(2).toString("hex")}`);
    const cookIFirstParty = await firstPartyWithHandle(`cook-i-${randomBytes(2).toString("hex")}`);
    const cookJ = await withHandle(`cook-j-${randomBytes(2).toString("hex")}`);
    const cookKFirstParty = await firstPartyWithHandle(`cook-k-${randomBytes(2).toString("hex")}`);
    const cookL = await withHandle(`cook-l-${randomBytes(2).toString("hex")}`);
    const cookM = await withHandle(`cook-m-${randomBytes(2).toString("hex")}`);
    const cookN = await withHandle(`cook-n-${randomBytes(2).toString("hex")}`);
    const cookO = await withHandle(`cook-o-${randomBytes(2).toString("hex")}`);
    const cookP = await withHandle(`cook-p-${randomBytes(2).toString("hex")}`);
    const cookQ = await withHandle(`cook-q-${randomBytes(2).toString("hex")}`);
    const cookRFirstParty = await firstPartyWithHandle(`cook-r-${randomBytes(2).toString("hex")}`);
    const cookS = await withHandle(`cook-s-${randomBytes(2).toString("hex")}`);
    const cookT = await withHandle(`cook-t-${randomBytes(2).toString("hex")}`);
    const cookU = await withHandle(`cook-u-${randomBytes(2).toString("hex")}`);
    const cookV = await withHandle(`cook-v-${randomBytes(2).toString("hex")}`);
    const cookW = await withHandle(`cook-w-${randomBytes(2).toString("hex")}`);
    const cookX = await withHandle(`cook-x-${randomBytes(2).toString("hex")}`);
    const cookY = await withHandle(`cook-y-${randomBytes(2).toString("hex")}`);
    const cookZ = await withHandle(`cook-z-${randomBytes(2).toString("hex")}`);
    // Each project's setup makes its own owner, so the address differs per setup.
    const ownerEmail = `owner-${randomBytes(4).toString("hex")}@example.test`;
    const owner = await forResource(await signIn(await newCook(ownerEmail)));
    const settings = execFileSync("psql", [DB_URL, "-Atc", "select key || '=' || value from private.settings where key like 'limit_%'"], { encoding: "utf8" });
    const limits = Object.fromEntries(settings.trim().split("\n").map((line) => [line.split("=")[0], Number(line.split("=")[1])]));

    project.provide("auth", {
      issuer: auth,
      stackJwksUrl,
      testJwksUrl: `http://127.0.0.1:${port}/jwks.json`,
      setupUrl: `http://127.0.0.1:${port}`,
      testKey: { ...(await exportJWK(privateKey)), kid: testKid, alg: "ES256" },
      cookA: await forResource(cookAFirstParty),
      cookB: await forResource(cookBFirstParty),
      handleC,
      cookCMcpHost: await forResource(cookCFirstParty, "https://mcp.sudo.food"),
      revocable: await forResource(revocableFirstParty),
      cookAFirstParty,
      revocableFirstParty,
      handleA,
      cookD,
      handleD,
      cookE,
      cookF,
      cookG: await forResource(cookGFirstParty),
      cookGFirstParty,
      cookH,
      cookI: await forResource(cookIFirstParty),
      cookIFirstParty,
      cookJ,
      cookK: await forResource(cookKFirstParty),
      cookKFirstParty,
      cookL,
      cookM,
      cookN,
      cookO,
      cookP,
      cookQ,
      cookRFirstParty,
      cookS,
      cookT,
      cookU,
      cookV,
      cookW,
      cookX,
      cookY,
      cookZ,
      owner,
      limitCooks,
      grantCooks,
      publishCooks,
      voteCooks,
      variationCooks,
      staircaseCooks,
      authorWordsCooks,
      photoPlaceCooks,
      addPhotoCooks,
      mcpAddPhotoCooks,
      whatChangedCooks,
      finishCooks,
      formExpiryCooks,
      jobsCooks,
      photoLinkCooks,
      limits,
      secretKey: SECRET_KEY,
      publishableKey: PUBLISHABLE_KEY,
      mailUrl: MAILPIT_URL,
      s3: { accessKeyId: S3_PROTOCOL_ACCESS_KEY_ID, secretAccessKey: S3_PROTOCOL_ACCESS_KEY_SECRET },
      access: {
        teamDomain: `http://127.0.0.1:${port}`,
        aud: randomBytes(32).toString("hex"),
        ownerEmail,
        key: { ...(await exportJWK(accessKeys.privateKey)), kid: accessKid, alg: "RS256" },
      },
    });
  } catch (err) {
    await cleanUp();
    throw err;
  }

  return async () => {
    server.close();
    await cleanUp();
  };
}
