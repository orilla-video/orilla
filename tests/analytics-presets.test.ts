import { beforeAll, afterAll, it, expect } from "vitest";
import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { randomUUID, randomBytes } from "node:crypto";
const database = "analytic_presets_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL;
const org = randomUUID(),
  env = randomUUID(),
  otherEnv = randomUUID();
const users = ["admin", "member", "viewer", "outsider"].map((role) => ({
  id: randomUUID(),
  role,
  token: randomBytes(32).toString("base64url"),
  csrf: "",
}));
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  origin: string,
  created = false;
const cfg = {
  version: 1,
  range: "7:days",
  videoId: "course",
  metrics: ["views", "playing_time"],
  sections: ["activity", "views", "errors"],
  panels: [],
};
const base = () => `/dashboard/environments/${env}/analytics-presets`;
const headers = (i = 0) => ({
  cookie: "orilla_session=" + users[i].token,
  "x-csrf-token": users[i].csrf,
  origin,
});
const create = (i = 0, visibility = "personal", patch: object = {}) =>
  app.inject({
    method: "POST",
    url: base(),
    headers: headers(i),
    payload: {
      id: randomUUID(),
      name: "Mi vista",
      visibility,
      config: cfg,
      ...patch,
    },
  });
const list = (i = 0) => app.inject({ url: base(), headers: headers(i) });
const put = (id: string, body: object, i = 0) =>
  app.inject({
    method: "PUT",
    url: base() + "/" + id,
    headers: headers(i),
    payload: body,
  });
const pref = (body: object, i = 0) =>
  app.inject({
    method: "PUT",
    url: `/dashboard/environments/${env}/analytics-preferences`,
    headers: headers(i),
    payload: body,
  });
const update = (p: any, patch: object = {}) => ({
  name: p.name,
  visibility: p.visibility,
  config: p.config,
  version: p.version,
  ...patch,
});
beforeAll(async () => {
  const local = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  admin = new Pool({
    connectionString: previous ?? local.DATABASE_URL,
    max: 1,
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(previous ?? local.DATABASE_URL);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  const { digest, csrfFor } = await import(
    "../apps/api/src/modules/identity/session.js"
  );
  origin = (await import("../packages/core/infrastructure/config.js")).config
    .webOrigin;
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Saved analytics tests')",
    [org],
  );
  for (const e of [env, otherEnv]) {
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Saved analytics tests')",
      [e],
    );
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Principal')",
      [e, org],
    );
  }
  for (const u of users) {
    u.csrf = csrfFor(u.token);
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,'synthetic')",
      [u.id, u.id + "@presets.example.test", u.role],
    );
    if (u.role !== "outsider")
      await pool.query(
        "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
        [org, u.id, u.role],
      );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [digest(u.token), u.id, digest(u.csrf)],
    );
  }
  app = await (await import("../apps/api/src/app.js")).buildApp();
});
afterAll(async () => {
  try {
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
it("persists actual session presets with explicit creator and own environment preferences", async () => {
  const r = await create();
  expect(r.statusCode, r.body).toBe(201);
  const p = r.json();
  expect(p).toMatchObject({
    name: "Mi vista",
    visibility: "personal",
    config: cfg,
    version: 1,
    mine: true,
    editable: true,
  });
  const result = await list();
  expect(result.json().data).toContainEqual(p);
  expect(result.json().preference).toEqual({
    time_zone: "local",
    active_preset_id: null,
    version: 0,
  });
  expect(result.headers["cache-control"]).toContain("no-store");
  expect((await app.inject(base())).statusCode).toBe(401);
  expect((await list(3)).statusCode).toBe(404);
  expect(
    (
      await app.inject({
        method: "POST",
        url: base(),
        headers: { ...headers(), origin: "https://evil.example" },
        payload: {},
      })
    ).statusCode,
  ).toBe(403);
});
it("keeps personal views private and permits readers personal changes while team writes require member", async () => {
  const p = (await create()).json(),
    team = (await create(0, "team")).json();
  expect((await list(1)).json().data.map((x: any) => x.id)).not.toContain(p.id);
  expect(
    (await list(2)).json().data.find((x: any) => x.id === team.id),
  ).toMatchObject({ mine: false, editable: false });
  expect((await put(p.id, update(p), 1)).statusCode).toBe(404);
  expect((await put(team.id, update(team), 2)).statusCode).toBe(403);
  expect((await create(2, "team")).statusCode).toBe(403);
  const personal = (await create(2)).json();
  expect(
    (
      await put(personal.id, update(personal, { name: "Solo para mí" }), 2)
    ).json(),
  ).toMatchObject({ name: "Solo para mí", version: 2 });
  expect(
    (await put(team.id, update(team, { name: "Equipo" }), 1)).statusCode,
  ).toBe(200);
  expect(
    (
      await put(
        team.id,
        update({ ...team, version: 2 }, { visibility: "personal" }),
        1,
      )
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: `/dashboard/environments/${otherEnv}/analytics-presets/${p.id}`,
        headers: headers(),
        payload: update(p),
      })
    ).statusCode,
  ).toBe(404);
});
it("recovers lost creation and update responses but refuses conflicting or stale edits and deletes", async () => {
  const id = randomUUID(),
    r = await create(0, "personal", { id }),
    p = r.json();
  expect((await create(0, "personal", { id })).json()).toEqual(p);
  expect(
    (await create(0, "personal", { id, name: "Different" })).statusCode,
  ).toBe(409);
  const body = update(p, { name: "Guardada" });
  const saved = await put(id, body);
  expect(saved.json().version).toBe(2);
  expect((await put(id, body)).json()).toEqual(saved.json());
  expect((await put(id, update(p, { name: "Stale" }))).statusCode).toBe(409);
  const remove = (version: number) =>
    app.inject({
      method: "DELETE",
      url: base() + "/" + id,
      headers: headers(),
      payload: { version },
    });
  expect((await remove(1)).statusCode).toBe(409);
  expect((await remove(2)).statusCode).toBe(204);
  expect((await remove(2)).statusCode).toBe(204);
});
it("rejects unsupported config, raw scalar coercion, duplicate fields and changed owners", async () => {
  for (const patch of [
    { name: " " },
    { id: "invalid" },
    { owner_id: users[1].id },
    { config: { ...cfg, version: 2 } },
    { config: { ...cfg, range: "90:days" } },
    { config: { ...cfg, metrics: [] } },
    { config: { ...cfg, metrics: ["views", "views"] } },
    { config: { ...cfg, sections: ["unknown"] } },
    { config: { ...cfg, panels: ["unknown"] } },
    { config: { ...cfg, videoId: "a\nb" } },
    { config: { ...cfg, extra: true } },
  ])
    expect(
      (await create(0, "personal", patch)).statusCode,
      JSON.stringify(patch),
    ).toBe(400);
  const p = (await create()).json();
  expect((await put(p.id, update(p, { version: "1" }))).statusCode).toBe(400);
});
it("versions preferences per user and drops inaccessible/deleted active selections", async () => {
  const team = (await create(0, "team")).json();
  expect(
    (
      await pref({ time_zone: "UTC", active_preset_id: team.id, version: 0 }, 2)
    ).json(),
  ).toMatchObject({ time_zone: "UTC", active_preset_id: team.id, version: 1 });
  expect((await list()).json().preference.time_zone).toBe("local");
  expect(
    (await pref({ time_zone: "local", active_preset_id: null, version: 0 }, 2))
      .statusCode,
  ).toBe(409);
  expect(
    (
      await pref({ time_zone: "UTC", active_preset_id: team.id, version: 0 }, 2)
    ).json().version,
  ).toBe(1);
  expect(
    (await put(team.id, update(team, { visibility: "personal" }))).statusCode,
  ).toBe(200);
  expect((await list(2)).json().preference).toMatchObject({
    time_zone: "UTC",
    active_preset_id: null,
  });
  expect(
    (await pref({ time_zone: "UTC", active_preset_id: team.id, version: 1 }, 2))
      .statusCode,
  ).toBe(404);
  expect(
    (await pref({ time_zone: "Mars", active_preset_id: null, version: 1 }, 2))
      .statusCode,
  ).toBe(400);
  const personal = (await create()).json();
  expect(
    (
      await pref(
        { time_zone: "UTC", active_preset_id: personal.id, version: 1 },
        2,
      )
    ).statusCode,
  ).toBe(404);
});
it("atomically enforces scoped quotas even when creations race", async () => {
  await pool.query("DELETE FROM analytics_presets WHERE environment_id=$1", [
    otherEnv,
  ]);
  await pool.query(
    "INSERT INTO analytics_presets(id,environment_id,owner_id,name,visibility,config,creation_hash) SELECT gen_random_uuid(),$1,$2,'Quota','personal',$3,'fixture' FROM generate_series(1,99)",
    [otherEnv, users[0].id, JSON.stringify(cfg)],
  );
  const submit = () =>
    app.inject({
      method: "POST",
      url: `/dashboard/environments/${otherEnv}/analytics-presets`,
      headers: headers(),
      payload: {
        id: randomUUID(),
        name: "Last slot",
        visibility: "personal",
        config: cfg,
      },
    });
  const results = await Promise.all([submit(), submit()]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([201, 429]);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM analytics_presets WHERE environment_id=$1",
        [otherEnv],
      )
    ).rows[0].n,
  ).toBe(100);
});
it("clears another users active selection permanently when a team view becomes personal and is shared again", async () => {
  const team = (await create(0, "team")).json(),
    before = (await list(2)).json().preference;
  const active = (
    await pref({ ...before, active_preset_id: team.id }, 2)
  ).json();
  const personal = (
    await put(team.id, update(team, { visibility: "personal" }))
  ).json();
  expect((await list(2)).json().preference.active_preset_id).toBeNull();
  expect(
    (await put(team.id, update(personal, { visibility: "team" }))).statusCode,
  ).toBe(200);
  const after = (await list(2)).json().preference;
  expect(after.active_preset_id).toBeNull();
  expect(after.version).toBe(active.version + 1);
});

it("persists and replays version2 panel queries with stable semantic canonicalization", async () => {
  const { panelConfig } = await import("./helpers/analytics-panel-fixture.js");
  const id = randomUUID(),
    config = panelConfig();
  config.queries.analysis.comparison.b = ' [ "Chrome" ] ';
  const body = { id, name: "Panel queries", visibility: "personal", config };
  const first = await create(0, "personal", body);
  expect(first.statusCode, first.body).toBe(201);
  expect(first.json().config.queries.analysis.comparison.b).toBe('["Chrome"]');
  const reordered = {
    ...config,
    queries: Object.fromEntries(Object.entries(config.queries).reverse()),
  };
  const again = await create(0, "personal", { ...body, config: reordered });
  expect(again.statusCode, again.body).toBe(200);
  expect(again.json().id).toBe(id);
  const edited = panelConfig();
  edited.queries.engagement.measure = "retention";
  const write = update(first.json(), { config: edited });
  const saved = await put(id, write);
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json().config.queries.engagement.measure).toBe("retention");
  const retry = await put(id, write);
  expect(retry.statusCode, retry.body).toBe(200);
  expect(retry.json().version).toBe(2);
});
it("preserves historical version1 replay hashes when panel queries become available", async () => {
  const { createHash } = await import("node:crypto");
  const id = randomUUID();
  const creation = createHash("sha256")
    .update(JSON.stringify(["Historical view", "personal", cfg]))
    .digest("hex");
  await pool.query(
    "INSERT INTO analytics_presets(id,environment_id,owner_id,name,visibility,config,creation_hash) VALUES($1,$2,$3,'Historical view','personal',$4,$5)",
    [id, env, users[0].id, JSON.stringify(cfg), creation],
  );
  const replay = await create(0, "personal", {
    id,
    name: "Historical view",
    config: cfg,
  });
  expect(replay.statusCode, replay.body).toBe(200);
  expect(replay.json().config).toEqual(cfg);
});
it("keeps version2 personal queries available to viewers while rejecting shared writes and invalid query controls", async () => {
  const { panelConfig } = await import("./helpers/analytics-panel-fixture.js");
  const personal = await create(2, "personal", { config: panelConfig() });
  expect(personal.statusCode, personal.body).toBe(201);
  expect((await create(2, "team", { config: panelConfig() })).statusCode).toBe(
    403,
  );
  const bad = panelConfig();
  bad.queries.analysis.measurement = "sum";
  expect((await create(0, "personal", { config: bad })).statusCode).toBe(400);
  expect(
    (await list(0)).json().data.some((p: any) => p.id === personal.json().id),
  ).toBe(false);
});
it("prevents an older console from silently dropping a saved version2 panel query", async () => {
  const { panelConfig } = await import("./helpers/analytics-panel-fixture.js");
  const created = await create(0, "personal", { config: panelConfig() });
  expect(created.statusCode).toBe(201);
  const old = created.json();
  const downgraded = await put(old.id, update(old, { config: cfg }));
  expect(downgraded.statusCode, downgraded.body).toBe(400);
  expect(downgraded.json().code).toBe("PRESET_REQUIRES_REFRESH");
  expect(
    (await list()).json().data.find((p: any) => p.id === old.id).config.version,
  ).toBe(2);
});
