import { beforeAll, afterAll, it, expect } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { csrfFor, digest } from "../apps/api/src/modules/identity/session.js";

const app = await buildApp();
const tenant = randomUUID(),
  foreign = randomUUID(),
  org = randomUUID(),
  reader = randomUUID();
const nativeKey = randomBytes(24).toString("hex"),
  foreignKey = randomBytes(24).toString("hex"),
  session = randomBytes(32).toString("base64url");
const headers = { authorization: "Bearer " + nativeKey };
const foreignHeaders = { authorization: "Bearer " + foreignKey };
const readerHeaders = {
  "x-environment-id": tenant,
  cookie: "orilla_session=" + session,
  "x-csrf-token": csrfFor(session),
  origin: config.webOrigin,
};
const tokens: Record<
  string,
  { id: string; secret: string; headers: { authorization: string } }
> = {};
let collectionKey: string;
const path = "/v1/data/collection-keys";
const createKey = (
  name = "Browser",
  h: Record<string, string> = headers,
  url = path,
) => app.inject({ method: "POST", url, headers: h, payload: { name } });
function packet(
  view = randomUUID(),
  sequence = 1,
  fields: Record<string, unknown> = {},
  key = collectionKey,
): {
  metadata: { transmission_timestamp: number };
  events: Array<Record<string, unknown>>;
} {
  const now = Date.now();
  return {
    metadata: { transmission_timestamp: now },
    events: [
      {
        ake: key,
        xid: view,
        xsqno: sequence,
        uti: now - 100,
        e: "play",
        ...fields,
      },
    ],
  };
}
const send = (body: unknown, extra: Record<string, string> = {}) =>
  app.inject({
    method: "POST",
    url: "/",
    headers: { "content-type": "text/plain", ...extra },
    payload: JSON.stringify(body),
  });

beforeAll(async () => {
  for (const [id, key] of [
    [tenant, nativeKey],
    [foreign, foreignKey],
  ]) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Data ingest fixture",
    ]);
    await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
      digest(key),
      id,
    ]);
  }
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Data ingest fixture')",
    [org],
  );
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Test')",
    [tenant, org],
  );
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Reader','fixture')",
    [reader, `data-${reader}@example.test`],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
    [org, reader],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [digest(session), reader, digest(csrfFor(session))],
  );
  for (const [name, scopes] of Object.entries({
    read: ["data:read"],
    write: ["data:write"],
    video: ["video:read", "video:write"],
    system: ["system:read", "system:write"],
  })) {
    const id = randomBytes(18).toString("base64url"),
      secret = randomBytes(32).toString("base64url");
    tokens[name] = {
      id,
      secret,
      headers: {
        authorization:
          "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
      },
    };
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, digest(secret), tenant, scopes],
    );
  }
});
afterAll(async () => {
  await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await pool.query("DELETE FROM memberships WHERE organization_id=$1", [org]);
  await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
  await pool.query("DELETE FROM dashboard_users WHERE id=$1", [reader]);
  await app.close();
  await pool.end();
});

it("creates a publishable environment key and lists it without turning it into an API credential", async () => {
  const result = await createKey();
  expect(result.statusCode).toBe(201);
  collectionKey = result.json().data.collection_key;
  expect(result.json().data).toMatchObject({
    name: "Browser",
    publishable: true,
    collection_domain: "localhost:4321",
    revoked_at: null,
  });
  const list = await app.inject({ url: path, headers });
  expect(list.statusCode).toBe(200);
  expect(list.json().data[0].collection_key).toBe(collectionKey);
  expect(
    (
      await app.inject({
        url: path,
        headers: { authorization: "Bearer " + collectionKey },
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await app.inject({
        url: "/data/v1/collection-keys",
        headers: {
          authorization:
            "Basic " +
            Buffer.from(collectionKey + ":anything").toString("base64"),
        },
      })
    ).statusCode,
  ).toBe(401);
});

it("separates Data scopes from Video/System and dashboard readers from writers", async () => {
  expect(
    (
      await app.inject({
        url: "/data/v1/collection-keys",
        headers: tokens.read.headers,
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (await createKey("Basic", tokens.write.headers, "/data/v1/collection-keys"))
      .statusCode,
  ).toBe(201);
  expect(
    (await createKey("Denied", tokens.read.headers, "/data/v1/collection-keys"))
      .statusCode,
  ).toBe(403);
  for (const name of ["video", "system"])
    expect(
      (
        await app.inject({
          url: "/data/v1/collection-keys",
          headers: tokens[name].headers,
        })
      ).statusCode,
    ).toBe(403);
  expect(
    (await app.inject({ url: path, headers: readerHeaders })).statusCode,
  ).toBe(200);
  expect((await createKey("Denied", readerHeaders)).statusCode).toBe(403);
  const id = (await app.inject({ url: path, headers })).json().data[0].id;
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: path + "/" + id,
        headers: readerHeaders,
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: path + "/" + id,
        headers: foreignHeaders,
      })
    ).statusCode,
  ).toBe(404);
});

it("accepts actual compact fields over text/plain with public CORS and no login/session authorization", async () => {
  const view = randomUUID(),
    body = packet(view, 1, {
      xpntimscv: 0,
      vid: "external-hosted-video",
      uusid: "raw-viewer-identity",
      wur: "https://site.test/?secret=page",
      vsour: "https://media.test/?secret=source",
      viewer_ip: "1.2.3.4",
      tenant_id: foreign,
    });
  const result = await send(body, {
    origin: "https://customer.test",
    authorization: "Bearer invalid",
  });
  expect(result.statusCode).toBe(204);
  expect(result.headers["access-control-allow-origin"]).toBe("*");
  expect(result.headers["set-cookie"]).toBeUndefined();
  const row = (
    await pool.query(
      "SELECT * FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, view],
    )
  ).rows[0];
  expect(row.projection).toMatchObject({
    videoId: "external-hosted-video",
    attempted: true,
    sequence: { received: 1 },
  });
  expect(row.projection.viewerId).toMatch(/^[a-f0-9]{64}$/);
  const events = (
    await pool.query("SELECT * FROM data_events WHERE view_id=$1", [row.id])
  ).rows;
  expect(JSON.stringify({ row, events })).not.toMatch(
    /raw-viewer-identity|secret=|1\.2\.3\.4|media\.test|site\.test/,
  );
  expect(
    events[0].received_at.getTime() - events[0].occurred_at.getTime(),
  ).toBe(100);
  expect(events[0].transmitted_at).toBe(
    String(body.metadata.transmission_timestamp),
  );
});

it("does not authorize ingestion with an admin token or session when a collection key is absent", async () => {
  expect(
    (await send(packet(randomUUID(), 1, {}, "missing"), headers)).statusCode,
  ).toBe(401);
  expect(
    (await send(packet(randomUUID(), 1, {}, "missing"), readerHeaders))
      .statusCode,
  ).toBe(401);
});

it("replays identical lost responses without charging or duplicating events and rejects conflicts atomically", async () => {
  const view = randomUUID(),
    body = packet(view);
  expect((await send(body)).statusCode).toBe(204);
  const budget = (
    await pool.query(
      "SELECT events FROM data_ingest_budgets WHERE tenant_id=$1",
      [tenant],
    )
  ).rows[0].events;
  expect((await send(body)).statusCode).toBe(204);
  expect(
    (
      await pool.query(
        "SELECT events FROM data_ingest_budgets WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].events,
  ).toBe(budget);
  const conflict = packet(view, 2);
  conflict.events.unshift({ ...body.events[0], e: "pause" });
  expect((await send(conflict)).statusCode).toBe(409);
  const row = (
    await pool.query(
      "SELECT * FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, view],
    )
  ).rows[0];
  expect(row.event_count).toBe(1);
});

it("repairs reversed deltas and preserves a transient error when the terminal snapshot clears it", async () => {
  const view = randomUUID(),
    now = Date.now();
  const terminal = packet(view, 3, {
    e: "viewend",
    xtitofifr: 30,
    xpntimscv: 100,
    xwati: 130,
    xst: now - 200,
  });
  expect((await send(terminal)).statusCode).toBe(204);
  let row = (
    await pool.query(
      "SELECT projection FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, view],
    )
  ).rows[0];
  expect(row.projection.hasFatalError).toBeNull();
  const early = packet(view, 1, { e: "playing", xtitofifr: 30, xpntimscv: 0 });
  early.events.push({
    ...early.events[0],
    xsqno: 2,
    e: "error",
    percd: 42,
    persy: "fatal",
  });
  expect((await send(early)).statusCode).toBe(204);
  row = (
    await pool.query(
      "SELECT projection FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, view],
    )
  ).rows[0];
  expect(row.projection).toMatchObject({
    playingTimeMs: 100,
    playbackFailure: true,
    sequence: { complete: true, received: 3 },
  });
  expect(row.projection.errors[0].code).toBe("42");
});

it("bounds malformed/oversized intake before storage and supports application/json", async () => {
  for (const body of [
    {},
    packet(randomUUID(), 1, { xpntimscv: "10" }),
    packet(randomUUID(), 1, {}, "invalid"),
  ]) {
    expect((await send(body)).statusCode).toBeGreaterThanOrEqual(400);
  }
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/",
        headers: { "content-type": "text/plain" },
        payload: "{bad",
      })
    ).statusCode,
  ).toBe(400);
  expect((await send({ ignored: "x".repeat(512_000) })).statusCode).toBe(413);
  expect(
    (await app.inject({ method: "POST", url: "/", payload: packet() }))
      .statusCode,
  ).toBe(204);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: path + "/" + "-".repeat(36),
        headers,
      })
    ).statusCode,
  ).toBe(404);
});

it("serializes concurrent duplicate batches into one view and one stored event", async () => {
  const view = randomUUID(),
    body = packet(view);
  const results = await Promise.all(
    Array.from({ length: 8 }, () => send(body)),
  );
  expect(results.map((result) => result.statusCode)).toEqual(
    Array(8).fill(204),
  );
  const row = (
    await pool.query(
      "SELECT * FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, view],
    )
  ).rows[0];
  expect(row.event_count).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_events WHERE view_id=$1",
        [row.id],
      )
    ).rows[0].n,
  ).toBe(1);
});

it("uses one hashed viewer identity per environment across keys, without cross-environment correlation", async () => {
  const second = (await createKey("Second browser")).json().data.collection_key;
  const other = (await createKey("Foreign browser", foreignHeaders)).json().data
    .collection_key;
  const views = [randomUUID(), randomUUID(), randomUUID()];
  for (const [i, key] of [collectionKey, second, other].entries())
    expect(
      (await send(packet(views[i], 1, { uusid: "same-opaque-viewer" }, key)))
        .statusCode,
    ).toBe(204);
  const rows = (
    await pool.query(
      "SELECT sdk_view_id,projection FROM data_views WHERE sdk_view_id=ANY($1::text[])",
      [views],
    )
  ).rows;
  const viewer = (id: string) =>
    rows.find((row) => row.sdk_view_id === id).projection.viewerId;
  expect(viewer(views[0])).toBe(viewer(views[1]));
  expect(viewer(views[0])).not.toBe(viewer(views[2]));
  expect(
    (await app.inject({ url: path, headers }))
      .json()
      .data.every(
        (row: { collection_key: string }) => row.collection_key !== other,
      ),
  ).toBe(true);
});

it("allows cross-origin beacon preflight without allowing cross-origin configuration", async () => {
  const result = await app.inject({
    method: "OPTIONS",
    url: "/",
    headers: {
      origin: "https://customer.test",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  expect(result.statusCode).toBe(204);
  expect(result.headers["access-control-allow-origin"]).toBe("*");
  expect(result.headers["access-control-allow-credentials"]).toBeUndefined();
  const privateRoute = await app.inject({
    method: "OPTIONS",
    url: path,
    headers: {
      origin: "https://customer.test",
      "access-control-request-method": "POST",
    },
  });
  expect(privateRoute.headers["access-control-allow-origin"]).toBeUndefined();
});

it("revokes keys idempotently, rejects subsequent events and cannot revoke a foreign key", async () => {
  const created = (await createKey("Revoke")).json().data;
  expect(
    (await send(packet(randomUUID(), 1, {}, created.collection_key)))
      .statusCode,
  ).toBe(204);
  for (let i = 0; i < 2; i++)
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: path + "/" + created.id,
          headers,
        })
      ).statusCode,
    ).toBe(204);
  expect(
    (await send(packet(randomUUID(), 1, {}, created.collection_key)))
      .statusCode,
  ).toBe(401);
});

it("enforces the active key cap under concurrent creation and rejects coerced or unknown configuration", async () => {
  for (const payload of [
    { name: false },
    { name: "   " },
    { name: "Valid", tenant_id: foreign },
  ])
    expect(
      (await app.inject({ method: "POST", url: path, headers, payload }))
        .statusCode,
    ).toBe(400);
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, i) => createKey("Concurrent " + i)),
  );
  expect(
    results.every((result) => [201, 409].includes(result.statusCode)),
  ).toBe(true);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_collection_keys WHERE tenant_id=$1 AND revoked_at IS NULL",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(10);
  const active = (
    await pool.query(
      "SELECT id FROM data_collection_keys WHERE tenant_id=$1 AND collection_key<>$2 AND revoked_at IS NULL LIMIT 1",
      [tenant, collectionKey],
    )
  ).rows[0];
  await app.inject({ method: "DELETE", url: path + "/" + active.id, headers });
  expect((await createKey("Replacement")).statusCode).toBe(201);
});

it("never persists query or fragment credentials from relative error URLs in events or projections", async () => {
  const view = randomUUID();
  expect(
    (
      await send(
        packet(view, 1, {
          e: "error",
          player_error_message:
            "GET /stream/video.m3u8?token=relative-private#fragment-private and //media.example/video?signature=scheme-private failed",
        }),
      )
    ).statusCode,
  ).toBe(204);
  const data = (
    await pool.query(
      "SELECT v.projection,e.payload FROM data_views v JOIN data_events e ON e.view_id=v.id WHERE v.tenant_id=$1 AND v.sdk_view_id=$2",
      [tenant, view],
    )
  ).rows;
  expect(JSON.stringify(data)).not.toMatch(
    /relative-private|fragment-private|scheme-private|token=|signature=/,
  );
});
