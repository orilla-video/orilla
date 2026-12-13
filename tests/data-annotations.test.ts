import {
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  it,
  expect,
  vi,
} from "vitest";
import { readFile } from "node:fs/promises";
import { randomUUID, randomBytes } from "node:crypto";
import { pool } from "../packages/core/infrastructure/db.js";
import { buildApp } from "../apps/api/src/app.js";
import { digest, csrfFor } from "../apps/api/src/modules/identity/session.js";
import { config } from "../packages/core/infrastructure/config.js";
const app = await buildApp(),
  base = "/data/v1/annotations";
let tenant: string,
  foreign: string,
  token: string,
  reader: string,
  other: string,
  secret: string,
  body: { date: number; note: string };
const auth = (id = token) => ({
  authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
});
const call = (
  path = base,
  method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
  payload?: Record<string, unknown>,
  id = token,
) => app.inject({ url: path, method, payload, headers: auth(id) });
async function create(patch: Record<string, unknown> = {}) {
  const r = await call(base, "POST", { ...body, ...patch });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().data;
}
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  tenant = randomUUID();
  foreign = randomUUID();
  token = randomUUID();
  reader = randomUUID();
  other = randomUUID();
  secret = randomUUID();
  body = {
    date: Math.floor(Date.now() / 1000) - 60,
    note: "Versión 🎥\n<script>alert(1)</script>",
  };
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data annotations API fixture')",
      [id],
    );
  for (const [id, env, scopes] of [
    [token, tenant, ["data:read", "data:write"]],
    [reader, tenant, ["data:read"]],
    [other, foreign, ["data:read", "data:write"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,$4)",
      [id, env, digest(secret), scopes],
    );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

it("persists literal notes and fractional UTC dates through compatible CRUD and logical deletion", async () => {
  const value = await create({
    date: body.date + 0.123,
    sub_property_id: foreign,
  });
  expect(value).toMatchObject({
    date: new Date((body.date + 0.123) * 1000).toISOString(),
    note: body.note,
    sub_property_id: foreign,
    orilla: { version: 1 },
  });
  expect((await call(base + "/" + value.id)).json().data).toEqual(value);
  const patch = await call(base + "/" + value.id, "PATCH", {
    ...body,
    note: "Nueva versión",
    version: 1,
  });
  expect(patch.statusCode).toBe(200);
  expect(patch.json().data).toMatchObject({
    sub_property_id: foreign,
    orilla: { version: 2 },
  });
  expect(
    (await call(base + "/" + value.id, "PATCH", { ...body, version: 1 }))
      .statusCode,
  ).toBe(409);
  const cleared = await call(base + "/" + value.id, "PATCH", {
    ...body,
    sub_property_id: "",
    version: 2,
  });
  expect(cleared.statusCode).toBe(200);
  expect(cleared.json().data.sub_property_id).toBeNull();
  expect(
    (await call(base + "/" + value.id + "?version=2", "DELETE")).statusCode,
  ).toBe(409);
  const deleted = await call(base + "/" + value.id + "?version=3", "DELETE");
  expect(deleted.statusCode).toBe(204);
  expect(deleted.body).toBe("");
  expect((await call(base + "/" + value.id)).statusCode).toBe(404);
  expect((await call(base + "/" + value.id, "DELETE")).statusCode).toBe(404);
  expect((await call()).json()).toMatchObject({ data: [], total_row_count: 0 });
  expect(
    (
      await pool.query("SELECT deleted_at FROM data_annotations WHERE id=$1", [
        value.id,
      ])
    ).rows[0].deleted_at,
  ).toBeTruthy();
});

it("enforces Data write and tenant ownership without treating a customer subproperty as authority", async () => {
  const value = await create({ sub_property_id: foreign });
  expect((await call(base, "POST", body, reader)).statusCode).toBe(403);
  expect(
    (await call(base + "/" + value.id, "GET", undefined, reader)).statusCode,
  ).toBe(200);
  for (const [method, payload] of [
    ["GET", undefined],
    ["PATCH", body],
    ["DELETE", undefined],
  ] as const) {
    expect(
      (await call(base + "/" + value.id, method, payload, other)).statusCode,
    ).toBe(404);
    if (method !== "GET")
      expect(
        (await call(base + "/" + value.id, method, payload, reader)).statusCode,
      ).toBe(403);
  }
  expect((await call(base, "GET", undefined, other)).json()).toMatchObject({
    data: [],
    total_row_count: 0,
  });
  for (const id of ["invalid-id", randomUUID()])
    expect((await call(base + "/" + id)).statusCode).toBe(404);
});

it("requires complete PATCH input and rejects malformed bodies and query options", async () => {
  const value = await create();
  for (const patch of [
    { note: "" },
    { note: "x".repeat(4001) },
    { note: "bad\0text" },
    { date: "123" },
    { date: null },
    { date: 1e20 },
    { sub_property_id: null },
    { sub_property_id: "x".repeat(256) },
    { version: 1 },
    { unknown: 1 },
  ])
    expect(
      (await call(base, "POST", { ...body, ...patch })).statusCode,
      JSON.stringify(patch),
    ).toBe(400);
  for (const payload of [
    { note: "Missing date" },
    { date: body.date },
    { ...body, version: 0 },
    { ...body, request_id: randomUUID() },
  ])
    expect(
      (await call(base + "/" + value.id, "PATCH", payload)).statusCode,
    ).toBe(400);
  for (const query of [
    "?page=0",
    "?limit=101",
    "?limit=1&limit=2",
    "?timeframe[]=401:days",
    "?timeframe[]=2&timeframe[]=1",
    "?filters[]=video_id:x",
    "?sub_property_id=" + foreign,
    "?timeframe[]=-8640000000000&timeframe[]=1",
  ])
    expect((await call(base + query)).statusCode, query).toBe(400);
  expect((await call(base + "/" + value.id + "?unknown=1")).statusCode).toBe(
    400,
  );
  expect(
    (await call(base + "/" + value.id + "?version=0", "DELETE")).statusCode,
  ).toBe(400);
  expect((await call(base + "?page=2", "POST", body)).statusCode).toBe(400);
});

it("bounds new dates but allows a note edit on an unchanged date older than the creation window", async () => {
  for (const date of [body.date - 400 * 86400, body.date + 15 * 86400])
    expect((await call(base, "POST", { ...body, date })).statusCode).toBe(400);
  const value = await create();
  await pool.query(
    "UPDATE data_annotations SET date='2020-01-01T10:20:30.123Z' WHERE id=$1",
    [value.id],
  );
  const date = 1577874030.123;
  const updated = await call(base + "/" + value.id, "PATCH", {
    note: "Nota antigua corregida",
    date,
    version: 1,
  });
  expect(updated.statusCode, updated.body).toBe(200);
  expect(updated.json().data.date).toBe("2020-01-01T10:20:30.123Z");
  expect(
    (
      await call(base + "/" + value.id, "PATCH", {
        note: "No mover fecha antigua",
        date: date + 1,
        version: 2,
      })
    ).statusCode,
  ).toBe(400);
});

it("orders stable same-date pages, includes future annotations in the unfiltered catalog and excludes the upper window boundary", async () => {
  const a = await create(),
    b = await create(),
    c = await create({ date: body.date + 30 }),
    future = await create({ date: body.date + 3600 });
  const list = (await call()).json();
  expect(list.total_row_count).toBe(4);
  expect(list.data.map((v: { id: string }) => v.id)).toEqual([
    future.id,
    c.id,
    ...[a.id, b.id].sort().reverse(),
  ]);
  expect(list.timeframe).toBeUndefined();
  const query = "?order_direction=asc&limit=1&page=2";
  expect((await call(base + query)).json()).toMatchObject({
    total_row_count: 4,
    data: [{ id: [a.id, b.id].sort()[1] }],
  });
  expect((await call(base + "?page=5&limit=1")).json()).toMatchObject({
    total_row_count: 4,
    data: [],
  });
  const range = (
    await call(
      base + "?timeframe[]=" + body.date + "&timeframe[]=" + (body.date + 30),
    )
  ).json();
  expect(range.total_row_count).toBe(2);
  expect(range.timeframe).toEqual([body.date, body.date + 30]);
  expect(
    (await call(base + "?timeframe[]=24:hours")).json().total_row_count,
  ).toBe(3);
});

it("recovers an accepted creation after a lost acknowledgement, including after edit, without duplicating or reviving a deleted annotation", async () => {
  const request_id = randomUUID(),
    payload = { ...body, request_id };
  const first = await create({ request_id });
  expect(first.id).not.toBe(request_id);
  expect((await call(base, "POST", payload)).statusCode).toBe(200);
  expect(
    (
      await call(base, "POST", {
        ...payload,
        note: "Different initial request",
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await call(base + "/" + first.id, "PATCH", {
        ...body,
        note: "Edited later",
        version: 1,
      })
    ).statusCode,
  ).toBe(200);
  const retried = await call(base, "POST", payload);
  expect(retried.statusCode).toBe(200);
  expect(retried.json().data).toMatchObject({
    id: first.id,
    note: "Edited later",
    orilla: { version: 2 },
  });
  expect((await call()).json().total_row_count).toBe(1);
  await call(base + "/" + first.id + "?version=2", "DELETE");
  expect((await call(base, "POST", payload)).statusCode).toBe(410);
});

it("serializes concurrent retries, isolates request keys by environment and accepts only one stale-version replacement", async () => {
  const request_id = randomUUID(),
    payload = { ...body, request_id };
  const responses = await Promise.all([
    call(base, "POST", payload),
    call(base, "POST", payload),
  ]);
  expect(responses.map((v) => v.statusCode).sort()).toEqual([200, 201]);
  expect(new Set(responses.map((v) => v.json().data.id)).size).toBe(1);
  const id = responses[0].json().data.id,
    foreignResponse = await call(base, "POST", payload, other);
  expect(foreignResponse.statusCode).toBe(201);
  expect(foreignResponse.json().data.id).not.toBe(id);
  const edited = await Promise.all(
    ["First", "Second"].map((note) =>
      call(base + "/" + id, "PATCH", { ...body, note, version: 1 }),
    ),
  );
  expect(edited.map((v) => v.statusCode).sort()).toEqual([200, 409]);
  expect((await call(base + "/" + id)).json().data.orilla.version).toBe(2);
});

it("caps active annotations under concurrent creation and frees capacity only after deletion", async () => {
  const value = await create();
  await pool.query(
    "INSERT INTO data_annotations(id,tenant_id,date,note) SELECT gen_random_uuid(),$1,$2,'Capacity fixture' FROM generate_series(1,9998)",
    [tenant, new Date(body.date * 1000)],
  );
  const responses = await Promise.all([
    call(base, "POST", body),
    call(base, "POST", body),
  ]);
  expect(responses.map((v) => v.statusCode).sort()).toEqual([201, 409]);
  expect((await call()).json().total_row_count).toBe(10000);
  await call(base + "/" + value.id, "DELETE");
  expect((await call(base, "POST", body)).statusCode).toBe(201);
});

it("uses one repeatable snapshot for count and page while another transaction deletes a matching row", async () => {
  const a = await create(),
    b = await create(),
    client = await pool.connect();
  const connect = pool.connect.bind(pool),
    query = client.query.bind(client);
  let release!: () => void, ready!: () => void;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    counted = new Promise<void>((resolve) => {
      ready = resolve;
    });
  const connectSpy = vi
    .spyOn(pool, "connect")
    .mockImplementation(((...args: any[]) =>
      args.length
        ? (connect as any)(...args)
        : Promise.resolve(client)) as any);
  const querySpy = vi.spyOn(client, "query").mockImplementation(((
    ...args: any[]
  ) => {
    const result = (query as any)(...args);
    if (
      typeof args[0] === "string" &&
      args[0].includes("count(*)") &&
      args[0].includes("data_annotations")
    )
      return Promise.resolve(result).then(async (value) => {
        ready();
        await gate;
        return value;
      });
    return result;
  }) as any);
  const response = call();
  try {
    await counted;
    await pool.query("DELETE FROM data_annotations WHERE id=$1", [b.id]);
    release();
    const snapshot = (await response).json();
    expect(snapshot.total_row_count).toBe(2);
    expect(snapshot.data.map((v: { id: string }) => v.id).sort()).toEqual(
      [a.id, b.id].sort(),
    );
  } finally {
    release();
    await response;
    querySpy.mockRestore();
    connectSpy.mockRestore();
  }
  expect((await call()).json().total_row_count).toBe(1);
});

it("native readers can inspect notes while writes require membership and CSRF for the selected environment", async () => {
  const org = randomUUID(),
    user = randomUUID(),
    session = randomBytes(32).toString("base64url");
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Annotation native API fixture')",
      [org],
    );
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Native')",
      [tenant, org],
    );
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Reader','synthetic-only')",
      [user, user + "@example.invalid"],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
      [org, user],
    );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [digest(session), user, digest(csrfFor(session))],
    );
    const headers = {
      cookie: "orilla_session=" + session,
      "x-environment-id": tenant,
      "x-csrf-token": csrfFor(session),
      origin: config.webOrigin,
    };
    expect(
      (await app.inject({ url: "/v1/data/annotations", headers })).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          url: "/v1/data/annotations",
          method: "POST",
          headers,
          payload: body,
        })
      ).statusCode,
    ).toBe(403);
    await pool.query(
      "UPDATE memberships SET role='member' WHERE organization_id=$1 AND user_id=$2",
      [org, user],
    );
    expect(
      (
        await app.inject({
          url: "/v1/data/annotations",
          method: "POST",
          headers: { ...headers, "x-csrf-token": "" },
          payload: body,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: "/v1/data/annotations",
          method: "POST",
          headers,
          payload: body,
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          url: "/v1/data/annotations",
          headers: { ...headers, "x-environment-id": foreign },
        })
      ).statusCode,
    ).toBe(404);
  } finally {
    await pool.query("DELETE FROM environments WHERE organization_id=$1", [
      org,
    ]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});
