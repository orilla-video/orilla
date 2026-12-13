import { beforeAll, beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { SMTPServer } from "smtp-server";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
const previous = { ...process.env },
  database = "notification_dispatch_" + randomUUID().replaceAll("-", "");
let tenant: string,
  admin: Pool,
  pool: Pool,
  created = false,
  smtp: SMTPServer,
  http: Server,
  local: string;
let app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>;
let transaction: typeof import("../packages/core/infrastructure/db.js").transaction,
  config: typeof import("../packages/core/infrastructure/config.js").config;
const mail: Array<{ to: string[]; body: string }> = [],
  requests: Array<{ path: string; body: Record<string, any> }> = [];
let status = 200,
  response = "ok";
beforeAll(async () => {
  const root =
      previous.DATABASE_URL ??
      JSON.parse(await readFile(".local/runtime.json", "utf8")).DATABASE_URL,
    uri = new URL(root);
  admin = new Pool({ connectionString: root, max: 1 });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  process.env.NOTIFICATION_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ["AUTH", "STARTTLS"],
    logger: false,
    onData(stream, session, callback) {
      let body = "";
      stream.on("data", (c) => (body += c.toString()));
      stream.on("end", () => {
        mail.push({ to: session.envelope.rcptTo.map((v) => v.address), body });
        callback();
      });
    },
  });
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  Object.assign(process.env, {
    SMTP_HOST: "127.0.0.1",
    SMTP_FROM: "notifications@orilla.example.test",
    SMTP_PORT: String((smtp.server.address() as AddressInfo).port),
    SMTP_TLS_MODE: "local",
    SMTP_USER: "",
    SMTP_PASSWORD: "",
  });
  ({ pool, transaction } = await import(
    "../packages/core/infrastructure/db.js"
  ));
  ({ config } = await import("../packages/core/infrastructure/config.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app = await (await import("../apps/api/src/app.js")).buildApp();
  http = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c.toString()));
    req.on("end", () => {
      requests.push({ path: req.url!, body: JSON.parse(body) });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(response);
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  local = "http://127.0.0.1:" + (http.address() as AddressInfo).port;
});
beforeEach(async () => {
  tenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Dispatch fixture')",
    [tenant],
  );
  mail.length = 0;
  requests.length = 0;
  status = 200;
  response = "ok";
});
afterEach(async () => {
  if (tenant) {
    await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM access_tokens WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  }
});
afterAll(async () => {
  try {
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    if (http) await new Promise<void>((r) => http.close(() => r()));
    if (smtp) await new Promise<void>((r) => smtp.close(r));
    for (const k of Object.keys(process.env))
      if (!(k in previous)) delete process.env[k];
    Object.assign(process.env, previous);
  }
});
async function fixture(type: "pagerduty" | "slack" | "email" = "pagerduty") {
  const channel = randomUUID(),
    rule = randomUUID(),
    now = Date.now(),
    destination =
      type === "pagerduty"
        ? "a".repeat(32)
        : type === "slack"
          ? "https://hooks.slack.com/services/AAA/BBB/CCC"
          : "oncall@example.test";
  const { sealNotificationDestination } = await import(
    "../packages/core/notifications/notification-channel-secrets.js"
  );
  await pool.query(
    "INSERT INTO data_notification_channels(id,tenant_id,name,type,kind,enabled,destination_ciphertext,creation_request_id,creation_hash) VALUES($1,$2,$3,$4,'all',true,$5,$6,'fixture')",
    [
      channel,
      tenant,
      "On call",
      type,
      sealNotificationDestination(tenant, channel, type, destination),
      randomUUID(),
    ],
  );
  const { recordAlertTransition, closeAlertIncident } = await import(
    "../apps/api/src/modules/analytics/alert-transitions.js"
  );
  const incident = await transaction((db) =>
    recordAlertTransition(db, {
      tenantId: tenant,
      ruleId: rule,
      ruleVersion: 1,
      configuration: {
        name: "High startup <@channel>",
        metric: "current-concurrent-viewers",
        direction: "above",
        threshold: 1,
        interval_seconds: 30,
        minimum_concurrent_viewers: 0,
        cooldown_seconds: 0,
        severity: "alert",
        filters: [],
        webhook_endpoint_ids: [],
      },
      transition: {
        type: "opened",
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
    }),
  );
  return {
    channel,
    incident,
    destination,
    close: () =>
      transaction((db) =>
        closeAlertIncident(db, tenant, rule, now + 1000, "rule_disabled"),
      ),
  };
}
const localRequest: typeof fetch = async (input, init) => {
  const u = new URL(String(input));
  expect(["hooks.slack.com", "events.pagerduty.com"]).toContain(u.hostname);
  expect(init?.redirect).toBe("error");
  expect(init?.signal).toBeTruthy();
  return fetch(
    local + (u.hostname === "hooks.slack.com" ? "/slack" : "/pagerduty"),
    init,
  );
};
it("delivers actual local SMTP and HTTP provider messages, accepts only provider ACK and keeps secrets out of audit", async () => {
  const { dispatchIncidentNotification } = await import(
      "../packages/core/notifications/incident-notifications.js"
    ),
    { sendIncidentNotification } = await import(
      "../packages/core/notifications/notification-transport.js"
    );
  const email = await fixture("email");
  expect(
    await dispatchIncidentNotification((m) =>
      sendIncidentNotification(m, localRequest),
    ),
  ).toBe(true);
  expect(mail).toHaveLength(1);
  expect(mail[0].to).toEqual([email.destination]);
  expect(mail[0].body).toContain("Message-ID:");
  expect(mail[0].body).toContain(email.incident);
  // Independent subscriptions prevent earlier channels from also receiving new fixtures.
  await pool.query(
    "UPDATE data_notification_channels SET enabled=false WHERE id=$1",
    [email.channel],
  );
  await fixture("slack");
  expect(
    await dispatchIncidentNotification((m) =>
      sendIncidentNotification(m, localRequest),
    ),
  ).toBe(true);
  expect(requests[0].path).toBe("/slack");
  expect(requests[0].body.mrkdwn).toBe(false);
  expect(requests[0].body.text).not.toContain("<@channel>");
  await pool.query(
    "UPDATE data_notification_channels SET enabled=false WHERE tenant_id=$1",
    [tenant],
  );
  const pd = await fixture();
  status = 202;
  response = JSON.stringify({ status: "success" });
  expect(
    await dispatchIncidentNotification((m) =>
      sendIncidentNotification(m, localRequest),
    ),
  ).toBe(true);
  const trigger = requests[1].body;
  expect(trigger).toMatchObject({
    routing_key: pd.destination,
    event_action: "trigger",
  });
  const { sealNotificationDestination } = await import(
    "../packages/core/notifications/notification-channel-secrets.js"
  );
  await pool.query(
    "UPDATE data_notification_channels SET destination_ciphertext=$2,kind='anomaly',version=2 WHERE id=$1",
    [
      pd.channel,
      sealNotificationDestination(
        tenant,
        pd.channel,
        "pagerduty",
        "b".repeat(32),
      ),
    ],
  );
  await pd.close();
  expect(
    await dispatchIncidentNotification((m) =>
      sendIncidentNotification(m, localRequest),
    ),
  ).toBe(true);
  expect(requests[2].body).toMatchObject({
    routing_key: pd.destination,
    event_action: "resolve",
    dedup_key: trigger.dedup_key,
  });
  const audit = (
    await pool.query(
      "SELECT attempts,delivered_at,last_status,last_error FROM data_channel_deliveries",
    )
  ).rows;
  expect(
    audit.every(
      (r) => r.attempts === 1 && r.delivered_at && r.last_error === null,
    ),
  ).toBe(true);
});
it("retries rejected provider ACKs with bounded errors, then exhausts twelve attempts", async () => {
  const { dispatchIncidentNotification } = await import(
      "../packages/core/notifications/incident-notifications.js"
    ),
    { sendIncidentNotification } = await import(
      "../packages/core/notifications/notification-transport.js"
    );
  await fixture("slack");
  response = "provider_secret_diagnostic";
  expect(
    await dispatchIncidentNotification((m) =>
      sendIncidentNotification(m, localRequest),
    ),
  ).toBe(true);
  let row = (await pool.query("SELECT * FROM data_channel_deliveries")).rows[0];
  expect(row.delivered_at).toBeNull();
  expect(row.last_error).toBe("provider_rejected");
  expect(JSON.stringify(row)).not.toContain(response);
  expect(
    await dispatchIncidentNotification(async () => ({ status: 202 })),
  ).toBe(false);
  await pool.query(
    "UPDATE data_channel_deliveries SET next_attempt_at=now()-interval '1 second'",
  );
  response = "x".repeat(8193);
  await dispatchIncidentNotification((m) =>
    sendIncidentNotification(m, localRequest),
  );
  row = (await pool.query("SELECT * FROM data_channel_deliveries")).rows[0];
  expect(row.last_error).toBe("provider_response_limit");
  await pool.query(
    "UPDATE data_channel_deliveries SET next_attempt_at=now()-interval '1 second',attempts=11",
  );
  status = 429;
  response = "rate_limited";
  await dispatchIncidentNotification((m) =>
    sendIncidentNotification(m, localRequest),
  );
  row = (await pool.query("SELECT * FROM data_channel_deliveries")).rows[0];
  expect(row.attempts).toBe(12);
  expect(row.last_status).toBe(429);
  expect(
    await dispatchIncidentNotification(async () => ({ status: 202 })),
  ).toBe(false);
});
it("orders close behind an opening lease and fences late results from an expired attempt", async () => {
  const { dispatchIncidentNotification } = await import(
    "../packages/core/notifications/incident-notifications.js"
  );
  const f = await fixture();
  await f.close();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  const first = dispatchIncidentNotification(async () => {
    entered();
    await gate;
    throw new Error("lost ACK");
  });
  try {
    await started;
    expect(
      await dispatchIncidentNotification(async () => ({ status: 202 })),
    ).toBe(false);
    await pool.query(
      "UPDATE data_channel_deliveries SET lease_until=now()-interval '1 second',next_attempt_at=now()-interval '1 second' WHERE attempts=1",
    );
    expect(
      await dispatchIncidentNotification(async () => ({ status: 202 })),
    ).toBe(true);
  } finally {
    release();
    await first;
  }
  const opening = (
    await pool.query("SELECT * FROM data_channel_deliveries ORDER BY id")
  ).rows[0];
  expect(opening.attempts).toBe(2);
  expect(opening.delivered_at).not.toBeNull();
  expect(opening.last_error).toBeNull();
  const types: string[] = [];
  expect(
    await dispatchIncidentNotification(async (m) => {
      types.push(m.event.type);
      return { status: 202 };
    }),
  ).toBe(true);
  expect(types).toEqual(["data.incident.closed"]);
});
it("pauses disabled channels, cancels deleted pending delivery and preserves attempts when the encryption key is missing", async () => {
  const { dispatchIncidentNotification } = await import(
    "../packages/core/notifications/incident-notifications.js"
  );
  const f = await fixture();
  const key = config.notificationEncryptionKey;
  try {
    config.notificationEncryptionKey = "";
    expect(
      await dispatchIncidentNotification(async () => ({ status: 202 })),
    ).toBe(false);
  } finally {
    config.notificationEncryptionKey = key;
  }
  expect(
    (await pool.query("SELECT attempts FROM data_channel_deliveries")).rows[0]
      .attempts,
  ).toBe(0);
  await pool.query(
    "UPDATE data_notification_channels SET enabled=false WHERE id=$1",
    [f.channel],
  );
  expect(
    await dispatchIncidentNotification(async () => ({ status: 202 })),
  ).toBe(false);
  const token = randomUUID();
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(token).digest("hex"),
    tenant,
  ]);
  const deleted = await app.inject({
    method: "DELETE",
    url: "/v1/data/notification-channels/" + f.channel + "?version=1",
    headers: { authorization: "Bearer " + token },
  });
  expect(deleted.statusCode).toBe(204);
  expect(
    (await pool.query("SELECT cancelled_at FROM data_channel_deliveries"))
      .rows[0].cancelled_at,
  ).not.toBeNull();
  expect(
    await dispatchIncidentNotification(async () => ({ status: 202 })),
  ).toBe(false);
});
it("rejects cross-environment/type ciphertext substitution before attempting a delivery", async () => {
  const { sealNotificationDestination, openNotificationDestination } =
    await import(
      "../packages/core/notifications/notification-channel-secrets.js"
    );
  const id = randomUUID(),
    encrypted = sealNotificationDestination(
      tenant,
      id,
      "pagerduty",
      "a".repeat(32),
    );
  expect(openNotificationDestination(tenant, id, "pagerduty", encrypted)).toBe(
    "a".repeat(32),
  );
  expect(() =>
    openNotificationDestination(randomUUID(), id, "pagerduty", encrypted),
  ).toThrow();
  expect(() =>
    openNotificationDestination(tenant, id, "slack", encrypted),
  ).toThrow();
});
it("executes owned SDK channel CRUD and reads redacted direct-delivery incident audit", async () => {
  const { Orilla } = await import("../packages/sdk/src/index.js"),
    { dispatchIncidentNotification } = await import(
      "../packages/core/notifications/incident-notifications.js"
    );
  const token = randomUUID(),
    secret = randomUUID();
  await pool.query(
    "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,$4)",
    [
      token,
      tenant,
      createHash("sha256").update(secret).digest("hex"),
      ["data:read", "data:write"],
    ],
  );
  const origin = await app.listen({ host: "127.0.0.1", port: 0 }),
    client = new Orilla({
      baseURL: origin,
      tokenId: token,
      tokenSecret: secret,
    });
  const destination = "c".repeat(32),
    channel = await client.data.notificationChannels.create({
      request_id: randomUUID(),
      name: "SDK pager",
      type: "pagerduty",
      kind: "all",
      enabled: true,
      destination,
    });
  const list = await client.data.notificationChannels.list();
  expect(list.data[0].id).toBe(channel.id);
  expect(list.capabilities.encryption_configured).toBe(true);
  expect(JSON.stringify(list)).not.toContain(destination);
  const updated = await client.data.notificationChannels.update(channel.id, {
    version: 1,
    name: "SDK paused",
    kind: "threshold",
    enabled: false,
  });
  expect(updated.version).toBe(2);
  const f = await fixture();
  await dispatchIncidentNotification(async () => ({ status: 202 }));
  const incident = await client.data.incidents.retrieve(f.incident!);
  expect(incident.data.orilla.channel_notifications).toEqual([
    expect.objectContaining({
      channel_id: f.channel,
      type: "pagerduty",
      status: "delivered",
      attempts: 1,
    }),
  ]);
  expect(JSON.stringify(incident)).not.toContain(f.destination);
  await client.data.notificationChannels.delete(channel.id, 2);
  expect(
    (await client.data.notificationChannels.list()).data.some(
      (c) => c.id === channel.id,
    ),
  ).toBe(false);
});
