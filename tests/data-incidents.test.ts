import { beforeAll, beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { buildApp } from "../apps/api/src/app.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import {
  recordAlertTransition,
  closeAlertIncident,
} from "../apps/api/src/modules/analytics/alert-transitions.js";
import { thresholdConfig } from "../packages/data/src/alert-threshold.js";
import { dispatchWebhooks } from "../packages/core/notifications/webhooks.js";
const app = await buildApp();
let tenant: string, foreign: string, token: string, secret: string;
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
const base = "/data/v1/incidents";
const get = (path = base) =>
  app.inject({
    url: path,
    headers: {
      authorization:
        "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
    },
  });
beforeEach(async () => {
  tenant = randomUUID();
  foreign = randomUUID();
  token = randomUUID();
  secret = randomUUID();
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data incidents API fixture')",
      [id],
    );
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [token, digest(secret), tenant, ["data:read"]],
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
async function incident(
  env = tenant,
  ruleId = randomUUID(),
  severity: "warning" | "alert" = "alert",
  destinations: string[] = [],
) {
  const at = Date.now() - 120000;
  return (await transaction((db) =>
    recordAlertTransition(db, {
      tenantId: env,
      ruleId,
      ruleVersion: 1,
      configuration: {
        ...thresholdConfig({
          metric: "current-concurrent-viewers",
          threshold: 10,
          severity,
        }),
        name: "Incident test",
        filters: ["video_id:example"],
        webhook_endpoint_ids: destinations,
      },
      processedAt: at + 60000,
      sample: {
        at: at + 60000,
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
    }),
  ))!;
}

it("exposes the required schema with honest owned cohort metadata, nulls and empty terminal pages", async () => {
  const id = await incident();
  const response = await get();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    total_row_count: 1,
    data: [
      {
        id,
        affected_views: 0,
        status: "open",
        resolved_at: null,
        measurement: "current-concurrent-viewers",
        threshold: 10,
        measured_value: 12,
        measured_value_on_close: null,
        sample_size: 12,
        sample_size_unit: "views",
        notifications: [],
      },
    ],
  });
  expect(response.json().data[0].orilla.population_semantics).toContain(
    "unique eligible",
  );
  expect((await get(base + "?page=2&limit=1")).json()).toMatchObject({
    data: [],
    total_row_count: 1,
  });
  const detail = await get(base + "/" + id);
  expect(detail.statusCode).toBe(200);
  expect(detail.json().data.id).toBe(id);
  expect(detail.json().timeframe).toHaveLength(2);
});

it("filters status/severity, correlates only the same rule within the environment, and keeps other environments private", async () => {
  const ruleId = randomUUID(),
    first = await incident(tenant, ruleId, "warning");
  await transaction((db) =>
    closeAlertIncident(db, tenant, ruleId, Date.now(), "rule_edited"),
  );
  const second = await incident(tenant, ruleId);
  const foreignId = await incident(foreign, ruleId);
  expect((await get(base + "/" + foreignId)).statusCode).toBe(404);
  expect((await get(base + "/" + foreignId + "/related")).statusCode).toBe(404);
  expect(
    (await get(base + "?status=open&severity=alert"))
      .json()
      .data.map((x: { id: string }) => x.id),
  ).toEqual([second]);
  expect(
    (await get(base + "/" + first + "/related"))
      .json()
      .data.map((x: { id: string }) => x.id),
  ).toEqual([second]);
  expect((await get(base + "/" + randomUUID())).statusCode).toBe(404);
  expect((await get(base + "/invalid")).statusCode).toBe(404);
});

it("rejects counts outside exact JavaScript integer range instead of rounding them", async () => {
  const id = await incident();
  await pool.query(
    "UPDATE data_incidents SET observed_views=9007199254740993 WHERE id=$1",
    [id],
  );
  const response = await get(base + "/" + id);
  expect(response.statusCode).toBe(409);
  expect(response.json().error.type).toBe("numeric_range");
});

it("rejects unsupported/private sorts, duplicate parameters and out-of-range pagination instead of silently ignoring them", async () => {
  const id = await incident();
  for (const query of [
    "?order_by=negative_impact",
    "?limit=101",
    "?page=0",
    "?status=open&status=closed",
    "?timeframe[]=24:hours",
    "?severity=critical",
    "?order_direction=sideways",
  ])
    expect((await get(base + query)).statusCode, query).toBe(400);
  expect((await get(base + "/" + id + "/related?status=open")).statusCode).toBe(
    400,
  );
});

it("retains actual delivery state across retries and endpoint deletion using the same stable event ID", async () => {
  const endpoint = randomUUID();
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,'https://alerts.example.invalid/path?token=PRIVATE','PRIVATE-SECRET')",
    [endpoint, tenant],
  );
  const id = await incident(tenant, randomUUID(), "alert", [endpoint]);
  let data = (await get(base + "/" + id)).json().data;
  expect(data.notifications).toEqual([]);
  expect(data.orilla.notifications[0]).toMatchObject({
    status: "queued",
    attempts: 0,
    last_attempt_at: null,
  });
  const bodies: string[] = [];
  await dispatchWebhooks(async (_address, body) => {
    bodies.push(body);
    return 503;
  });
  data = (await get(base + "/" + id)).json().data;
  expect(data.notifications).toHaveLength(1);
  expect(data.orilla.notifications[0]).toMatchObject({
    status: "retrying",
    attempts: 1,
    last_status: 503,
  });
  await pool.query(
    "UPDATE webhook_deliveries SET next_attempt_at=now() WHERE endpoint_id=$1",
    [endpoint],
  );
  await dispatchWebhooks(async (_address, body) => {
    bodies.push(body);
    return 204;
  });
  expect(bodies).toHaveLength(2);
  expect(JSON.parse(bodies[0]).id).toBe(JSON.parse(bodies[1]).id);
  await pool.query("DELETE FROM webhook_endpoints WHERE id=$1", [endpoint]);
  const final = await get(base + "/" + id);
  data = final.json().data;
  expect(data.orilla.notifications[0]).toMatchObject({
    status: "delivered",
    attempts: 2,
    last_status: 204,
  });
  expect(data.notifications[0].attempted_at).toBeTruthy();
  expect(final.body).not.toContain("PRIVATE");
});

it("reports a disabled destination as paused and an undelivered deleted one as cancelled", async () => {
  const endpoint = randomUUID();
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,'https://alerts.example.invalid/path','synthetic-only')",
    [endpoint, tenant],
  );
  const id = await incident(tenant, randomUUID(), "alert", [endpoint]);
  await pool.query("UPDATE webhook_endpoints SET enabled=false WHERE id=$1", [
    endpoint,
  ]);
  expect(
    (await get(base + "/" + id)).json().data.orilla.notifications[0].status,
  ).toBe("paused");
  await pool.query("DELETE FROM webhook_endpoints WHERE id=$1", [endpoint]);
  expect(
    (await get(base + "/" + id)).json().data.orilla.notifications[0],
  ).toMatchObject({ status: "cancelled", attempts: 0, last_attempt_at: null });
});

it("retains an indeterminate attempt after a post-send database rollback and retries the same event", async () => {
  const endpoint = randomUUID(),
    guard = "test_alert_ack_" + randomUUID().replaceAll("-", "");
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,'https://alerts.example.invalid/ack','synthetic-only')",
    [endpoint, tenant],
  );
  const id = await incident(tenant, randomUUID(), "alert", [endpoint]),
    events: string[] = [];
  await pool.query(
    `CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic post-send failure'; END; $$`,
  );
  try {
    await pool.query(
      `CREATE TRIGGER ${guard} BEFORE UPDATE ON webhook_deliveries FOR EACH ROW WHEN(NEW.endpoint_id='${endpoint}' AND NEW.last_status=204) EXECUTE FUNCTION ${guard}()`,
    );
    await expect(
      dispatchWebhooks(async (_address, body) => {
        events.push(JSON.parse(body).id);
        return 204;
      }),
    ).rejects.toThrow("synthetic post-send failure");
    const data = (await get(base + "/" + id)).json().data;
    expect(data.orilla.notifications[0]).toMatchObject({
      status: "indeterminate",
      attempts: 1,
      last_status: null,
      last_error: "delivery_outcome_unknown",
    });
    expect(data.notifications).toHaveLength(1);
    expect(data.orilla.notifications[0].last_attempt_at).toBeTruthy();
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS ${guard} ON webhook_deliveries`);
    await pool.query(`DROP FUNCTION ${guard}()`);
  }
  await pool.query(
    "UPDATE webhook_deliveries SET next_attempt_at=now() WHERE endpoint_id=$1",
    [endpoint],
  );
  await dispatchWebhooks(async (_address, body) => {
    events.push(JSON.parse(body).id);
    return 204;
  });
  expect(new Set(events).size).toBe(1);
  expect(events).toHaveLength(2);
  expect(
    (await get(base + "/" + id)).json().data.orilla.notifications[0],
  ).toMatchObject({ status: "delivered", attempts: 2, last_status: 204 });
});

it("bounds abandoned attempts at twelve and retains their unknown outcome after destination deletion", async () => {
  const endpoint = randomUUID(),
    guard = "test_alert_cap_" + randomUUID().replaceAll("-", "");
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,'https://alerts.example.invalid/cap','synthetic-only')",
    [endpoint, tenant],
  );
  const id = await incident(tenant, randomUUID(), "alert", [endpoint]),
    events: string[] = [];
  await pool.query(
    `CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic post-send failure'; END; $$`,
  );
  try {
    await pool.query(
      `CREATE TRIGGER ${guard} BEFORE UPDATE ON webhook_deliveries FOR EACH ROW WHEN(NEW.endpoint_id='${endpoint}' AND NEW.last_status=204) EXECUTE FUNCTION ${guard}()`,
    );
    for (let i = 0; i < 12; i++) {
      await pool.query(
        "UPDATE webhook_deliveries SET next_attempt_at=now() WHERE endpoint_id=$1",
        [endpoint],
      );
      await expect(
        dispatchWebhooks(async (_address, body) => {
          events.push(JSON.parse(body).id);
          return 204;
        }),
      ).rejects.toThrow("synthetic post-send failure");
    }
    await dispatchWebhooks(async () => {
      throw new Error("unexpected thirteenth send");
    });
    expect(events).toHaveLength(12);
    expect(new Set(events).size).toBe(1);
    await pool.query("DELETE FROM webhook_endpoints WHERE id=$1", [endpoint]);
    expect(
      (await get(base + "/" + id)).json().data.orilla.notifications[0],
    ).toMatchObject({
      status: "indeterminate",
      attempts: 12,
      last_error: "delivery_outcome_unknown",
    });
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS ${guard} ON webhook_deliveries`);
    await pool.query(`DROP FUNCTION ${guard}()`);
  }
});

it("serializes an active claim and fences a late acknowledgement after its lease is reclaimed", async () => {
  const endpoint = randomUUID();
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,'https://alerts.example.invalid/fence','synthetic-only')",
    [endpoint, tenant],
  );
  const id = await incident(tenant, randomUUID(), "alert", [endpoint]),
    events: string[] = [];
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    ready = new Promise<void>((resolve) => {
      started = resolve;
    });
  const first = dispatchWebhooks(async (_address, body) => {
    events.push(JSON.parse(body).id);
    started();
    await gate;
    return 204;
  });
  await ready;
  try {
    let secondSent = false;
    await dispatchWebhooks(async () => {
      secondSent = true;
      return 204;
    });
    expect(secondSent).toBe(false);
    await pool.query(
      "UPDATE webhook_deliveries SET next_attempt_at=now() WHERE endpoint_id=$1",
      [endpoint],
    );
    await dispatchWebhooks(async (_address, body) => {
      events.push(JSON.parse(body).id);
      return 503;
    });
    release();
    await first;
    expect(
      (await get(base + "/" + id)).json().data.orilla.notifications[0],
    ).toMatchObject({ status: "retrying", attempts: 2, last_status: 503 });
    expect(new Set(events).size).toBe(1);
    expect(events).toHaveLength(2);
  } finally {
    release();
    await first;
  }
});

it("exhausts twelve real controlled attempts without creating duplicate incidents or event identities", async () => {
  const endpoint = randomUUID();
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,'https://alerts.example.invalid/exhaust','synthetic-only')",
    [endpoint, tenant],
  );
  const id = await incident(tenant, randomUUID(), "alert", [endpoint]);
  const eventIds: string[] = [];
  for (let i = 0; i < 12; i++) {
    await pool.query(
      "UPDATE webhook_deliveries SET next_attempt_at=now() WHERE endpoint_id=$1",
      [endpoint],
    );
    await dispatchWebhooks(async (_address, body) => {
      eventIds.push(JSON.parse(body).id);
      return 503;
    });
  }
  await dispatchWebhooks(async () => {
    throw new Error("thirteenth attempt must not run");
  });
  const data = (await get(base + "/" + id)).json().data;
  expect(eventIds).toHaveLength(12);
  expect(new Set(eventIds).size).toBe(1);
  expect(data.orilla.notifications[0]).toMatchObject({
    status: "failed",
    attempts: 12,
    last_status: 503,
  });
  expect((await get()).json().total_row_count).toBe(1);
  // An explicit replay resets the automatic budget, not the retained attempt history.
  await pool.query(
    "UPDATE webhook_deliveries SET attempts=0,attempt_token=NULL,next_attempt_at=now(),last_status=NULL,last_error=NULL WHERE endpoint_id=$1",
    [endpoint],
  );
  await dispatchWebhooks(async () => 503);
  expect(
    (await get(base + "/" + id)).json().data.orilla.notifications[0],
  ).toMatchObject({ status: "retrying", attempts: 13, last_status: 503 });
});
