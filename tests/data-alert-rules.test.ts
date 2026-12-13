import { beforeAll, beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { randomUUID, randomBytes } from "node:crypto";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { buildApp } from "../apps/api/src/app.js";
import { digest, csrfFor } from "../apps/api/src/modules/identity/session.js";
import { config } from "../packages/core/infrastructure/config.js";
import { initialFailureBucket } from "../packages/data/src/alert-anomaly.js";
import { recordAlertTransition } from "../apps/api/src/modules/analytics/alert-transitions.js";
const app = await buildApp();
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
let tenant: string,
  foreign: string,
  token: string,
  readToken: string,
  secret: string;
const base = "/data/v1/alert-rules";
const body = {
  name: "Audience",
  metric: "current-concurrent-viewers",
  threshold: 10,
};
const auth = (id = token) => ({
  authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
});
const call = (
  url = base,
  method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
  payload?: Record<string, unknown>,
  id = token,
) => app.inject({ url, method, payload, headers: auth(id) });
async function create() {
  const r = await call(base, "POST", body);
  expect(r.statusCode).toBe(201);
  return r.json().data;
}
beforeEach(async () => {
  tenant = randomUUID();
  foreign = randomUUID();
  token = randomUUID();
  readToken = randomUUID();
  secret = randomUUID();
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data alert rules API fixture')",
      [id],
    );
  for (const [id, scopes] of [
    [token, ["data:read", "data:write"]],
    [readToken, ["data:read"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, digest(secret), tenant, scopes],
    );
});
afterEach(() =>
  pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]),
);
afterAll(async () => {
  await app.close();
  await pool.end();
});

it("creates, reads, replaces with version control and soft-deletes an owned rule", async () => {
  const rule = await create();
  expect(rule).toMatchObject({
    version: 1,
    enabled: true,
    configuration: {
      name: "Audience",
      interval_seconds: 60,
      filters: [],
      webhook_endpoint_ids: [],
    },
  });
  expect((await call()).json().data.map((r: { id: string }) => r.id)).toEqual([
    rule.id,
  ]);
  expect((await call(base + "/" + rule.id)).json().data.id).toBe(rule.id);
  const updated = await call(base + "/" + rule.id, "PUT", {
    ...body,
    threshold: 20,
    version: 1,
  });
  expect(updated.statusCode).toBe(200);
  expect(updated.json().data.version).toBe(2);
  expect(
    (await call(base + "/" + rule.id, "PUT", { ...body, version: 1 }))
      .statusCode,
  ).toBe(409);
  expect(
    (await call(base + "/" + rule.id + "?version=1", "DELETE")).statusCode,
  ).toBe(409);
  expect(
    (await call(base + "/" + rule.id + "?version=2", "DELETE")).statusCode,
  ).toBe(204);
  expect((await call(base + "/" + rule.id)).statusCode).toBe(404);
  expect((await call()).json().data).toEqual([]);
});

it("replays a caller creation request once even after a lost acknowledgement and rejects a changed body", async () => {
  const request_id = randomUUID();
  const first = await call(base, "POST", { ...body, request_id });
  expect(first.statusCode).toBe(201);
  const retry = await call(base, "POST", { ...body, request_id });
  expect(retry.statusCode).toBe(200);
  expect(retry.json().data.id).toBe(first.json().data.id);
  expect((await call()).json().data).toHaveLength(1);
  expect(
    (await call(base, "POST", { ...body, threshold: 20, request_id }))
      .statusCode,
  ).toBe(409);
  expect(
    (await call(base, "POST", { ...body, request_id: "invalid" })).statusCode,
  ).toBe(400);
  const edited = await call(base + "/" + first.json().data.id, "PUT", {
    ...body,
    threshold: 30,
    version: 1,
  });
  expect(edited.statusCode).toBe(200);
  const afterEdit = await call(base, "POST", { ...body, request_id });
  expect(afterEdit.statusCode).toBe(200);
  expect(afterEdit.json().data).toMatchObject({
    id: first.json().data.id,
    version: 2,
    configuration: { threshold: 30 },
  });
  await call(base + "/" + first.json().data.id + "?version=2", "DELETE");
  expect((await call(base, "POST", { ...body, request_id })).statusCode).toBe(
    410,
  );
});

it("scopes a concurrent creation request key to its environment and generates independent resource IDs", async () => {
  const other = randomUUID(),
    request_id = randomUUID();
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [other, digest(secret), foreign, ["data:read", "data:write"]],
  );
  const responses = await Promise.all([
    call(base, "POST", { ...body, request_id }),
    call(base, "POST", { ...body, request_id }, other),
  ]);
  expect(responses.map((response) => response.statusCode)).toEqual([201, 201]);
  const ids = responses.map((response) => response.json().data.id);
  expect(new Set(ids).size).toBe(2);
  expect(ids).not.toContain(request_id);
});

it("keeps anomaly incidents separate when a caller uses an anomaly stream ID as its creation request key", async () => {
  const stream = randomUUID(),
    at = Date.now();
  await pool.query(
    "INSERT INTO data_anomaly_streams(id,tenant_id,scope,state,last_member_at) VALUES($1,$2,'environment',$3,now())",
    [stream, tenant, JSON.stringify(initialFailureBucket())],
  );
  await transaction((db) =>
    recordAlertTransition(db, {
      tenantId: tenant,
      ruleId: stream,
      ruleVersion: 1,
      kind: "anomaly",
      processedAt: at,
      configuration: {
        name: "Anomaly test",
        metric: "failure_rate",
        threshold: 0.1,
        severity: "alert",
        algorithm: "orilla.failure-buckets.v1",
        scope: "environment",
        title: null,
        baseline: { views: 1000, failures: 0 },
        webhook_endpoint_ids: [],
      },
      sample: {
        at,
        value: 0.5,
        concurrentViewers: null,
        averageConcurrentViewers: null,
        populationSize: 1000,
      },
      evidence: { views: 1000, failures: 500 },
      transition: {
        type: "opened",
        startedAt: at,
        detectedAt: at,
        resolvedAt: null,
        value: 0.5,
        peakValue: 0.5,
      },
    }),
  );
  const created = await call(base, "POST", { ...body, request_id: stream });
  expect(created.statusCode).toBe(201);
  const rule = created.json().data;
  expect(
    (
      await call(base + "/" + rule.id, "PUT", {
        ...body,
        threshold: 30,
        version: 1,
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await pool.query(
        "SELECT status FROM data_incidents WHERE tenant_id=$1 AND rule_id=$2",
        [tenant, stream],
      )
    ).rows[0].status,
  ).toBe("open");
  expect(rule.id).not.toBe(stream);
});

it("rejects invalid bodies, unknown filters/options and unsafe/foreign destinations", async () => {
  const endpoint = randomUUID();
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,'https://alerts.example.invalid/foreign','synthetic-only')",
    [endpoint, foreign],
  );
  for (const patch of [
    { name: "" },
    { enabled: "true" },
    { metric: "private-score" },
    { filters: ["ip:1.2.3.4"] },
    { filters: ["video_title:bad\u0000value"] },
    { filters: Array(21).fill("video_id:x") },
    { webhook_endpoint_ids: [endpoint] },
    { webhook_endpoint_ids: ["missing"] },
    { unknown: true },
    { interval_seconds: null },
  ])
    expect(
      (await call(base, "POST", { ...body, ...patch })).statusCode,
      JSON.stringify(patch),
    ).toBe(400);
  expect((await call(base + "?timeframe[]=24:hours")).statusCode).toBe(400);
  expect(
    (await call(base + "/" + randomUUID() + "?version=1", "DELETE")).statusCode,
  ).toBe(404);
  expect((await call(base + "/invalid-id")).statusCode).toBe(404);
});

it("enforces read/write permission and does not leak endpoint URLs or signing secrets through Data access", async () => {
  expect((await call(base, "POST", body, readToken)).statusCode).toBe(403);
  const endpoint = randomUUID();
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,'https://alerts.example.invalid/private-path?token=PRIVATE','PRIVATE-SIGNING')",
    [endpoint, tenant],
  );
  const destinations = await call(
    base + "/destinations",
    "GET",
    undefined,
    readToken,
  );
  expect(destinations.statusCode).toBe(200);
  expect(destinations.json().data).toContainEqual({
    id: endpoint,
    display_name: "alerts.example.invalid",
    enabled: true,
  });
  expect(destinations.body).not.toContain("PRIVATE");
  expect(destinations.body).not.toContain("private-path");
  const rule = await create();
  expect(
    (
      await call(
        base + "/" + rule.id,
        "PUT",
        { ...body, version: 1 },
        readToken,
      )
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await call(
        base + "/" + rule.id + "?version=1",
        "DELETE",
        undefined,
        readToken,
      )
    ).statusCode,
  ).toBe(403);
});

it("edits force-close an open incident and preserve its opening snapshot/history", async () => {
  const rule = await create(),
    at = Date.now() - 60_000;
  await transaction(async (db) => {
    await db.query("SELECT id FROM data_alert_rules WHERE id=$1 FOR UPDATE", [
      rule.id,
    ]);
    await recordAlertTransition(db, {
      tenantId: tenant,
      ruleId: rule.id,
      ruleVersion: 1,
      configuration: rule.configuration,
      processedAt: Date.now(),
      sample: {
        at,
        value: 12,
        concurrentViewers: 12,
        averageConcurrentViewers: 12,
        populationSize: 12,
      },
      transition: {
        type: "opened",
        startedAt: at,
        detectedAt: at + 60000,
        resolvedAt: null,
        value: 12,
        peakValue: 12,
      },
    });
  });
  const update = await call(base + "/" + rule.id, "PUT", {
    ...body,
    threshold: 30,
    version: 1,
  });
  expect(update.statusCode).toBe(200);
  const incident = (
    await pool.query("SELECT * FROM data_incidents WHERE tenant_id=$1", [
      tenant,
    ])
  ).rows[0];
  expect(incident.status).toBe("closed");
  expect(incident.resolution_reason).toBe("rule_edited");
  expect(incident.configuration.threshold).toBe(10);
  expect(incident.value_on_close).toBeNull();
  expect(update.json().data.state.open).toBeNull();
  expect(
    (await call(base + "/" + rule.id + "?version=2", "DELETE")).statusCode,
  ).toBe(204);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_incidents WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(1);
});

it("caps rules at fifty per environment even when creates race", async () => {
  const rule = await create();
  await pool.query(
    "INSERT INTO data_alert_rules(id,tenant_id,configuration,state) SELECT gen_random_uuid(),$1,$2,$3 FROM generate_series(1,48)",
    [tenant, JSON.stringify(rule.configuration), JSON.stringify(rule.state)],
  );
  const results = await Promise.all([
    call(base, "POST", body),
    call(base, "POST", body),
  ]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
});

it("enables owned anomalies with versioned settings and disables/reset streams without destroying history", async () => {
  const path = "/data/v1/anomaly-settings";
  const absent = await call(path);
  expect(absent.statusCode).toBe(200);
  expect(absent.json().data).toMatchObject({
    enabled: false,
    version: 0,
    algorithm: "orilla.failure-buckets.v1",
  });
  expect(
    (await call(path, "PUT", { version: 0, enabled: true }, readToken))
      .statusCode,
  ).toBe(403);
  const enabled = await call(path, "PUT", { version: 0, enabled: true });
  expect(enabled.statusCode).toBe(200);
  expect(enabled.json().data).toMatchObject({
    enabled: true,
    version: 1,
    unknown_outcomes_pending: false,
  });
  expect(
    (await call(path, "PUT", { version: 0, enabled: false })).statusCode,
  ).toBe(409);
  expect(
    (await call(path, "PUT", { version: 1, enabled: false })).json().data,
  ).toMatchObject({ enabled: false, version: 2 });
});

it("native dashboard readers can inspect alerts but only writers with CSRF can modify their environment", async () => {
  const org = randomUUID(),
    user = randomUUID(),
    session = randomBytes(32).toString("base64url");
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Alert native API fixture')",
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
      (await app.inject({ url: "/v1/data/alert-rules", headers })).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ url: "/v1/data/incidents", headers })).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          url: "/v1/data/alert-rules",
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
          url: "/v1/data/alert-rules",
          method: "POST",
          headers: { ...headers, "x-csrf-token": "" },
          payload: body,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: "/v1/data/alert-rules",
          method: "POST",
          headers,
          payload: body,
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          url: "/v1/data/incidents",
          headers: { ...headers, "x-environment-id": foreign },
        })
      ).statusCode,
    ).toBe(404);
  } finally {
    await pool.query("DELETE FROM environments WHERE organization_id=$1", [
      org,
    ]);
    await pool.query("DELETE FROM memberships WHERE organization_id=$1", [org]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});

it("disabling anomaly settings force-closes its incident and resets pending streams with the opening snapshot intact", async () => {
  const path = "/data/v1/anomaly-settings";
  await call(path, "PUT", { enabled: true, version: 0 });
  const stream = randomUUID(),
    at = Date.now();
  await pool.query(
    "INSERT INTO data_anomaly_streams(id,tenant_id,scope,state,last_member_at) VALUES($1,$2,'environment',$3,now())",
    [stream, tenant, JSON.stringify({ ...initialFailureBucket(), views: 20 })],
  );
  await transaction((db) =>
    recordAlertTransition(db, {
      tenantId: tenant,
      ruleId: stream,
      ruleVersion: 1,
      kind: "anomaly",
      processedAt: at,
      configuration: {
        name: "Anomaly test",
        metric: "failure_rate",
        threshold: 0.1,
        severity: "alert",
        algorithm: "orilla.failure-buckets.v1",
        scope: "environment",
        title: null,
        baseline: { views: 1000, failures: 0 },
        webhook_endpoint_ids: [],
      },
      sample: {
        at,
        value: 0.5,
        concurrentViewers: null,
        averageConcurrentViewers: null,
        populationSize: 1000,
      },
      evidence: { views: 1000, failures: 500 },
      transition: {
        type: "opened",
        startedAt: at,
        detectedAt: at,
        resolvedAt: null,
        value: 0.5,
        peakValue: 0.5,
      },
    }),
  );
  expect(
    (await call(path, "PUT", { enabled: false, version: 1 })).statusCode,
  ).toBe(200);
  const incident = (
    await pool.query("SELECT * FROM data_incidents WHERE tenant_id=$1", [
      tenant,
    ])
  ).rows[0];
  expect(incident).toMatchObject({
    status: "closed",
    resolution_reason: "rule_disabled",
    configuration: { algorithm: "orilla.failure-buckets.v1" },
  });
  const reset = (
    await pool.query("SELECT * FROM data_anomaly_streams WHERE id=$1", [stream])
  ).rows[0];
  expect(reset.active).toBe(false);
  expect(reset.state.views).toBe(0);
});

it("settings updates reset current streams without rewriting retired stream history", async () => {
  const path = "/data/v1/anomaly-settings";
  await call(path, "PUT", { enabled: true, version: 0 });
  const retired = randomUUID();
  await pool.query(
    "INSERT INTO data_anomaly_streams(id,tenant_id,scope,title,active,state,last_member_at) VALUES($1,$2,'title','Retired title',false,$3,now()-interval '9 days')",
    [retired, tenant, JSON.stringify({ ...initialFailureBucket(), views: 20 })],
  );
  expect(
    (await call(path, "PUT", { enabled: false, version: 1 })).statusCode,
  ).toBe(200);
  expect(
    (
      await pool.query("SELECT state FROM data_anomaly_streams WHERE id=$1", [
        retired,
      ])
    ).rows[0].state.views,
  ).toBe(20);
});
