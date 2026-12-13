import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { csrfFor, digest } from "../apps/api/src/modules/identity/session.js";
const app = await buildApp(),
  tenant = randomUUID(),
  other = randomUUID(),
  org = randomUUID(),
  reader = randomUUID();
const key = randomBytes(24).toString("hex"),
  foreignKey = randomBytes(24).toString("hex"),
  session = randomBytes(32).toString("base64url");
const headers = { authorization: "Bearer " + key },
  foreign = { authorization: "Bearer " + foreignKey };
const readerHeaders = {
  "x-environment-id": tenant,
  cookie: "orilla_session=" + session,
  "x-csrf-token": csrfFor(session),
  origin: config.webOrigin,
};
const body = {
  type: "audio",
  url: "https://audio.example/spanish.wav",
  language_code: "es",
  name: "Español",
};
async function asset(status = "ready", managed = true) {
  const id = randomUUID(),
    primary = randomUUID();
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,mux_managed,media_tracks) VALUES($1,$2,$3,'Native audio fixture','video.mp4',$4,$5,1,2,$6,$7)",
    [
      id,
      tenant,
      randomUUID(),
      status,
      `assets/${id}/source`,
      managed,
      JSON.stringify([
        {
          id: primary,
          type: "audio",
          primary: true,
          status: "ready",
          name: "English",
          language_code: "en",
          max_channels: 1,
          duration: 2,
        },
      ]),
    ],
  );
  return { id, primary };
}
const path = (id: string) => `/v1/assets/${id}/audio-tracks`;
const create = (id: string, idem = randomUUID(), payload = body) =>
  app.inject({
    method: "POST",
    url: path(id),
    headers: { ...headers, "idempotency-key": idem },
    payload,
  });
beforeAll(async () => {
  for (const [id, name, secret] of [
    [tenant, "Audio panel API", key],
    [other, "Audio panel API foreign", foreignKey],
  ]) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [id, name]);
    await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
      createHash("sha256").update(secret).digest("hex"),
      id,
    ]);
  }
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Audio panel API')",
    [org],
  );
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Test')",
    [tenant, org],
  );
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Reader','unused fixture hash')",
    [reader, `audio-reader-${reader}@example.test`],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
    [org, reader],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [digest(session), reader, digest(csrfFor(session))],
  );
});
afterAll(async () => {
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(
      `DELETE FROM ${table} WHERE asset_id IN (SELECT id FROM assets WHERE tenant_id=$1)`,
      [tenant],
    );
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await pool.query("DELETE FROM environments WHERE id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await pool.query("DELETE FROM memberships WHERE organization_id=$1", [org]);
  await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
  await pool.query("DELETE FROM dashboard_users WHERE id=$1", [reader]);
  await app.close();
  await pool.end();
});
it("lists primary and alternatives separately from existing text management", async () => {
  const a = await asset(),
    created = await create(a.id);
  expect(created.statusCode).toBe(201);
  const track = created.json().data;
  expect(track).toMatchObject({
    type: "audio",
    name: "Español",
    primary: false,
    status: "preparing",
  });
  const list = await app.inject({ url: path(a.id), headers });
  expect(list.statusCode).toBe(200);
  expect(list.json().data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: a.primary,
        primary: true,
        name: "English",
      }),
      expect.objectContaining({ id: track.id, primary: false }),
    ]),
  );
  expect(JSON.stringify(list.json())).not.toContain("audio.example");
  expect(
    (await app.inject({ url: `/v1/assets/${a.id}/tracks`, headers })).json()
      .data,
  ).toEqual([]);
});
it("replays a lost native create response once and rejects changed or removed requests", async () => {
  const a = await asset(),
    idem = randomUUID(),
    first = await create(a.id, idem);
  expect(first.statusCode).toBe(201);
  const id = first.json().data.id;
  expect((await create(a.id, idem)).json().data.id).toBe(id);
  expect(
    (await create(a.id, idem, { ...body, name: "Changed" })).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: path(a.id) + "/" + id,
        headers,
      })
    ).statusCode,
  ).toBe(204);
  expect((await create(a.id, idem)).statusCode).toBe(410);
});
it("edits primary and alternate language/name and protects primary deletion for native assets", async () => {
  const a = await asset("ready", false),
    created = await create(a.id);
  expect(created.statusCode).toBe(201);
  const track = created.json().data;
  for (const [id, name] of [
    [a.primary, "Original"],
    [track.id, "Spanish audio"],
  ]) {
    const result = await app.inject({
      method: "PATCH",
      url: path(a.id) + "/" + id,
      headers,
      payload: { name, language_code: "es-MX" },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json().data).toMatchObject({
      id,
      name,
      language_code: "es-MX",
    });
  }
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: path(a.id) + "/" + a.primary,
        headers,
      })
    ).statusCode,
  ).toBe(400);
  for (let i = 0; i < 2; i++)
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: path(a.id) + "/" + track.id,
          headers,
        })
      ).statusCode,
    ).toBe(204);
});
it("retains atomic quota and per-group names through the native path", async () => {
  const a = await asset();
  expect(
    (await create(a.id, randomUUID(), { ...body, name: "English" })).statusCode,
  ).toBe(400);
  const results = await Promise.all(
    Array.from({ length: 11 }, (_, i) =>
      create(a.id, randomUUID(), { ...body, name: "Audio " + i }),
    ),
  );
  expect(results.filter((r) => r.statusCode === 201)).toHaveLength(10);
  expect(results.filter((r) => r.statusCode === 400)).toHaveLength(1);
});
it("enforces environment and dashboard reader permissions on every audio write", async () => {
  const a = await asset();
  expect(
    (await app.inject({ url: path(a.id), headers: foreign })).statusCode,
  ).toBe(404);
  expect(
    (await app.inject({ url: path(a.id), headers: readerHeaders })).statusCode,
  ).toBe(200);
  for (const method of ["POST", "PATCH", "DELETE"] as const) {
    const url = path(a.id) + (method === "POST" ? "" : "/" + a.primary);
    const payload =
      method === "POST"
        ? body
        : method === "PATCH"
          ? { name: "Changed" }
          : undefined;
    expect(
      (
        await app.inject({
          method,
          url,
          headers: { ...readerHeaders, "idempotency-key": randomUUID() },
          payload,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method,
          url,
          headers: { ...foreign, "idempotency-key": randomUUID() },
          payload,
        })
      ).statusCode,
    ).toBe(404);
  }
});
it("rejects raw coercion, text fields and cross-kind IDs before mutations", async () => {
  const a = await asset();
  for (const patch of [
    { name: false },
    { language_code: false },
    { type: "text" },
    { closed_captions: true },
    { url: "http://127.0.0.1/audio" },
  ])
    expect(
      (await create(a.id, randomUUID(), { ...body, ...patch } as typeof body))
        .statusCode,
    ).toBe(400);
  expect(
    (
      await app.inject({
        method: "PATCH",
        url: path(a.id) + "/" + a.primary,
        headers,
        payload: { name: false },
      })
    ).statusCode,
  ).toBe(400);
  const text = randomUUID();
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,track_type,text_type,language_code,name,source_text) VALUES($1,$2,'text','subtitles','en','Caption','WEBVTT')",
    [text, a.id],
  );
  for (const method of ["PATCH", "DELETE"] as const)
    expect(
      (
        await app.inject({
          method,
          url: path(a.id) + "/" + text,
          headers,
          payload: method === "PATCH" ? { name: "Caption 2" } : undefined,
        })
      ).statusCode,
    ).toBe(404);
});
it("requires a ready parent and an idempotency key for creation", async () => {
  const a = await asset("processing");
  expect((await create(a.id)).statusCode).toBe(400);
  const b = await asset();
  expect(
    (
      await app.inject({
        method: "POST",
        url: path(b.id),
        headers,
        payload: body,
      })
    ).statusCode,
  ).toBe(400);
});
it("rejects invalid file metadata and denies readers and foreign environments upload mutation", async () => {
  const a = await asset(),
    body = {
      filename: "voice.wav",
      sizeBytes: 100,
      contentType: "audio/wav",
      fingerprint: "a".repeat(64),
      language_code: "es",
    };
  const post = (
    payload: Record<string, unknown>,
    h: Record<string, string> = headers,
  ) =>
    app.inject({
      method: "POST",
      url: `/v1/assets/${a.id}/audio-uploads`,
      headers: { ...h, "idempotency-key": randomUUID() },
      payload,
    });
  for (const patch of [
    { sizeBytes: "100" },
    { filename: 99 },
    { language_code: true },
    { fingerprint: "bad" },
    { sizeBytes: 0 },
    { sizeBytes: 5 * 1024 ** 3 + 1 },
  ])
    expect((await post({ ...body, ...patch })).statusCode).toBe(400);
  expect((await post(body, readerHeaders)).statusCode).toBe(403);
  expect((await post(body, foreign)).statusCode).toBe(404);
  const upload = randomUUID(),
    key = `assets/${a.id}/tracks/pending/original`;
  await pool.query(
    "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes) VALUES($1,$2,$3,$4,$5,$6,100)",
    [upload, tenant, a.id, randomUUID(), "fixture", key],
  );
  try {
    expect(
      (
        await app.inject({
          url: `/v1/uploads/${upload}`,
          headers: readerHeaders,
        })
      ).statusCode,
    ).toBe(200);
    for (const [url, method, payload] of [
      [`/v1/uploads/${upload}/prepare`, "POST", undefined],
      [`/v1/uploads/${upload}/sign`, "POST", { method: "GET", key }],
      [`/v1/uploads/${upload}/complete`, "POST", undefined],
      [`/v1/uploads/${upload}`, "DELETE", undefined],
    ] as const) {
      expect(
        (await app.inject({ method, url, headers: readerHeaders, payload }))
          .statusCode,
      ).toBe(403);
      expect(
        (await app.inject({ method, url, headers: foreign, payload }))
          .statusCode,
      ).toBe(404);
    }
  } finally {
    await pool.query("DELETE FROM uploads WHERE id=$1", [upload]);
  }
});
