import { beforeAll, afterAll, it, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
const database = "notification_channels_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL,
  previousKey = process.env.NOTIFICATION_ENCRYPTION_KEY;
const tenant = randomUUID(),
  foreign = randomUUID(),
  writer = randomUUID(),
  reader = randomUUID(),
  other = randomUUID(),
  secret = randomUUID(),
  root = "/data/v1/notification-channels";
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  created = false;
const auth = (id = writer) => ({
    authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
  }),
  body = (extra: Record<string, unknown> = {}) => ({
    request_id: randomUUID(),
    name: "On call",
    type: "pagerduty",
    kind: "all",
    enabled: true,
    destination: "a".repeat(32),
    ...extra,
  });
const call = (
  url = root,
  method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
  payload?: Record<string, unknown>,
  id = writer,
) => app.inject({ url, method, payload, headers: auth(id) });
beforeAll(async () => {
  const local = JSON.parse(await readFile(".local/runtime.json", "utf8")),
    uri = new URL(previous ?? local.DATABASE_URL);
  admin = new Pool({ connectionString: uri.href, max: 1 });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  process.env.NOTIFICATION_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app = await (await import("../apps/api/src/app.js")).buildApp();
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Notifications fixture')",
      [id],
    );
  for (const [id, env, scopes] of [
    [writer, tenant, ["data:read", "data:write"]],
    [reader, tenant, ["data:read"]],
    [other, foreign, ["data:read", "data:write"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,$4)",
      [id, env, createHash("sha256").update(secret).digest("hex"), [...scopes]],
    );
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
    if (previousKey === undefined)
      delete process.env.NOTIFICATION_ENCRYPTION_KEY;
    else process.env.NOTIFICATION_ENCRYPTION_KEY = previousKey;
  }
});
it("creates redacted encrypted channels with replay, scoped versioning and read-only access", async () => {
  const input = body(),
    first = await call(root, "POST", input);
  expect(first.statusCode, first.body).toBe(201);
  const channel = first.json().data;
  expect(channel).toMatchObject({
    name: "On call",
    type: "pagerduty",
    kind: "all",
    version: 1,
    enabled: true,
    destination_configured: true,
  });
  expect(first.body).not.toContain(input.destination);
  const stored = (
    await pool.query("SELECT * FROM data_notification_channels WHERE id=$1", [
      channel.id,
    ])
  ).rows[0];
  expect(stored.destination_ciphertext).not.toContain(input.destination);
  expect(stored.destination_ciphertext).toMatch(/^v1\./);
  const replay = await call(root, "POST", input);
  expect(replay.statusCode).toBe(200);
  expect(replay.json().data.id).toBe(channel.id);
  const reordered = {
    destination: input.destination,
    enabled: input.enabled,
    kind: input.kind,
    type: input.type,
    name: input.name,
    request_id: input.request_id,
  };
  expect((await call(root, "POST", reordered)).statusCode).toBe(200);
  expect(
    (await call(root, "POST", { ...input, name: "Changed" })).statusCode,
  ).toBe(409);
  expect((await call(root, "POST", body(), reader)).statusCode).toBe(403);
  expect((await call(root, "GET", undefined, reader)).body).not.toContain(
    input.destination,
  );
  expect((await call(root, "GET", undefined, other)).json().data).toEqual([]);
  const update = {
    version: 1,
    name: "New on call",
    kind: "threshold",
    enabled: false,
  };
  expect(
    (await call(root + "/" + channel.id, "PUT", update, other)).statusCode,
  ).toBe(404);
  expect(
    (await call(root + "/" + channel.id, "PUT", update)).json().data,
  ).toMatchObject({ version: 2, enabled: false });
  expect((await call(root + "/" + channel.id, "PUT", update)).statusCode).toBe(
    409,
  );
  expect(
    (await call(root + "/" + channel.id + "?version=1", "DELETE")).statusCode,
  ).toBe(409);
  expect(
    (await call(root + "/" + channel.id + "?version=2", "DELETE")).statusCode,
  ).toBe(204);
  expect((await call(root, "POST", input)).statusCode).toBe(410);
});
it("caps channels and serializes concurrent creation replays per environment", async () => {
  const input = body();
  const responses = await Promise.all([
    call(root, "POST", input, other),
    call(root, "POST", input, other),
  ]);
  expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 201]);
  expect(responses[0].json().data.id).toBe(responses[1].json().data.id);
  await pool.query(
    `INSERT INTO data_notification_channels(id,tenant_id,name,type,kind,enabled,destination_ciphertext,creation_request_id,creation_hash) SELECT gen_random_uuid(),$1,'Capacity fixture','pagerduty','all',false,'unused',gen_random_uuid(),'unused' FROM generate_series(1,49)`,
    [foreign],
  );
  const full = await call(root, "POST", body(), other);
  expect(full.statusCode).toBe(409);
  expect(full.json().error.type).toBe("channel_limit");
});
it("validates destinations and rejects extraneous fields/query duplicates without reflecting credentials", async () => {
  for (const extra of [
    { type: "unknown" },
    { kind: "video" },
    { name: "\r\nBcc: x@test.example" },
    { destination: "short" },
    { type: "email", destination: "a@example.test,b@example.test" },
    { type: "slack", destination: "http://hooks.slack.com/services/A/B/C" },
    {
      type: "slack",
      destination: "https://hooks.slack.com.evil.test/services/A/B/C",
    },
    {
      type: "slack",
      destination: "https://hooks.slack.com/services/A/B/C?secret=x",
    },
    { type: "slack", destination: "https://hooks.slack.com/services/A/B/%2f" },
    { secret: "unsafe" },
    { enabled: "true" },
  ])
    expect((await call(root, "POST", body(extra))).statusCode).toBe(400);
  expect((await call(root + "?page=1")).statusCode).toBe(400);
  const slack = await call(
    root,
    "POST",
    body({
      type: "slack",
      destination: "https://hooks.slack.com/services/AAA/BBB/CCC",
      enabled: false,
    }),
  );
  expect(slack.statusCode, slack.body).toBe(201);
  expect(slack.body).not.toContain("services/");
  const id = slack.json().data.id;
  expect(
    (await call(root + "/" + id + "?version=1&version=1", "DELETE")).statusCode,
  ).toBe(400);
  await call(root + "/" + id + "?version=1", "DELETE");
});
it("queues matching channel snapshots atomically and closes with original destination after editing", async () => {
  const all = (await call(root, "POST", body())).json().data,
    anomaly = (await call(root, "POST", body({ kind: "anomaly" }))).json().data;
  const { transaction } = await import("../packages/core/infrastructure/db.js"),
    { recordAlertTransition, closeAlertIncident } = await import(
      "../apps/api/src/modules/analytics/alert-transitions.js"
    );
  const rule = randomUUID(),
    now = Date.now(),
    input = {
      tenantId: tenant,
      ruleId: rule,
      ruleVersion: 1,
      configuration: {
        name: "High startup",
        metric: "current-concurrent-viewers" as const,
        direction: "above" as const,
        threshold: 1,
        interval_seconds: 30,
        minimum_concurrent_viewers: 0,
        cooldown_seconds: 0,
        severity: "alert" as const,
        filters: [],
        webhook_endpoint_ids: [],
      },
      transition: {
        type: "opened" as const,
        startedAt: now,
        detectedAt: now,
        resolvedAt: null,
        value: 2,
        peakValue: 2,
      },
      sample: {
        at: now,
        value: 2,
        concurrentViewers: 2,
        averageConcurrentViewers: 2,
        populationSize: 2,
      },
      processedAt: now,
    };
  let incident: string | null = null;
  await expect(
    transaction(async (db) => {
      await recordAlertTransition(db, input);
      throw new Error("rollback fixture");
    }),
  ).rejects.toThrow("rollback fixture");
  expect(
    (await pool.query("SELECT count(*)::int n FROM data_channel_deliveries"))
      .rows[0].n,
  ).toBe(0);
  incident = await transaction((db) => recordAlertTransition(db, input));
  expect(incident).toBeTruthy();
  await transaction((db) => recordAlertTransition(db, input));
  const subscriptions = (
    await pool.query(
      "SELECT * FROM data_incident_channel_subscriptions WHERE incident_id=$1",
      [incident],
    )
  ).rows;
  expect(subscriptions).toHaveLength(1);
  expect(subscriptions[0]).toMatchObject({
    channel_id: all.id,
    channel_version: 1,
    type: "pagerduty",
  });
  expect(subscriptions[0].channel_id).not.toBe(anomaly.id);
  const old = subscriptions[0].destination_ciphertext;
  expect(
    (
      await call(root + "/" + all.id, "PUT", {
        version: 1,
        name: "New destination",
        kind: "anomaly",
        enabled: true,
        destination: "b".repeat(32),
      })
    ).statusCode,
  ).toBe(200);
  await transaction((db) =>
    closeAlertIncident(db, tenant, rule, now + 1000, "rule_disabled"),
  );
  const rows = (
    await pool.query(
      "SELECT * FROM data_channel_deliveries WHERE subscription_id=$1 ORDER BY id",
      [subscriptions[0].id],
    )
  ).rows;
  expect(rows).toHaveLength(2);
  expect(
    (
      await pool.query(
        "SELECT destination_ciphertext FROM data_incident_channel_subscriptions WHERE id=$1",
        [subscriptions[0].id],
      )
    ).rows[0].destination_ciphertext,
  ).toBe(old);
  for (const ch of [all, anomaly])
    await call(
      root + "/" + ch.id + "?version=" + (ch.id === all.id ? 2 : 1),
      "DELETE",
    );
});
