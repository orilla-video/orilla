import { beforeAll, beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import Mux from "@mux/ts";
import { Orilla } from "../packages/sdk/src/index.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { buildApp } from "../apps/api/src/app.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { evaluateDataAlertRules } from "../apps/api/src/modules/analytics/alert-evaluator.js";
const app = await buildApp();
let baseURL: string,
  tenant: string,
  token: string,
  readerToken: string,
  secret: string,
  sdk: Orilla,
  reader: Orilla,
  mux: Mux;
const paths: string[] = [];
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app.addHook("onRequest", async (req) => {
    paths.push(req.url);
  });
  baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
});
beforeEach(async () => {
  tenant = randomUUID();
  token = randomUUID();
  readerToken = randomUUID();
  secret = randomUUID();
  paths.length = 0;
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data incidents SDK fixture')",
    [tenant],
  );
  for (const [id, scopes] of [
    [token, ["data:read", "data:write"]],
    [readerToken, ["data:read"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, digest(secret), tenant, scopes],
    );
  sdk = new Orilla({ baseURL, tokenId: token, tokenSecret: secret });
  reader = new Orilla({ baseURL, tokenId: readerToken, tokenSecret: secret });
  mux = new Mux({
    baseURL,
    tokenId: readerToken,
    tokenSecret: secret,
    maxRetries: 0,
  });
});
afterEach(() => pool.query("DELETE FROM tenants WHERE id=$1", [tenant]));
afterAll(async () => {
  await app.close();
  await pool.end();
});

it("owns versioned rule and anomaly settings resources with typed values and reader restrictions", async () => {
  const rule = await sdk.data.alertRules.create({
    name: "SDK audience",
    metric: "current-concurrent-viewers",
    threshold: 0,
  });
  expect(rule.version).toBe(1);
  expect((await sdk.data.alertRules.list()).data[0].id).toBe(rule.id);
  expect((await sdk.data.alertRules.retrieve(rule.id)).id).toBe(rule.id);
  await expect(
    reader.data.alertRules.update(rule.id, {
      ...rule.configuration,
      enabled: true,
      version: rule.version,
    }),
  ).rejects.toMatchObject({ status: 403 });
  const updated = await sdk.data.alertRules.update(rule.id, {
    ...rule.configuration,
    enabled: false,
    version: 1,
  });
  expect(updated.version).toBe(2);
  await sdk.data.alertRules.delete(rule.id, updated.version);
  expect((await sdk.data.alertRules.list()).data).toEqual([]);
  const settings = await sdk.data.anomalies.retrieve();
  expect(settings.enabled).toBe(false);
  expect(
    (
      await sdk.data.anomalies.update({
        enabled: true,
        version: settings.version,
      })
    ).enabled,
  ).toBe(true);
});

it("actual Mux SDK and own SDK read real ingested/evaluated incidents with stable auto-pagination and related history", async () => {
  const rule = await sdk.data.alertRules.create({
    name: "SDK live sample",
    metric: "current-concurrent-viewers",
    threshold: 0,
  });
  const key = await sdk.data.collectionKeys.create({
    name: "SDK alert fixture",
  });
  const end = Math.floor((Date.now() - 20_000) / 5000) * 5000,
    base = end - 120_000,
    id = randomUUID();
  const events = [];
  for (let offset = 0; offset <= 120_000; offset += 5000)
    events.push({
      env_key: key.collection_key,
      view_id: id,
      view_sequence_number: events.length + 1,
      event: offset === 0 ? "playing" : "heartbeat",
      viewer_time: base + offset - 1000,
      view_start: base - 2000,
      view_time_to_first_frame: 1000,
      video_title: "SDK alert source",
    });
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events,
  });
  await pool.query(
    "UPDATE data_alert_rules SET created_at=$2,updated_at=$2,next_eval_at=$2 WHERE id=$1",
    [rule.id, new Date(base)],
  );
  for (const offset of [60_000, 115_000, 120_000])
    expect((await evaluateDataAlertRules(base + offset + 20000)).failed).toBe(
      0,
    );
  const native = await sdk.data.incidents.list({ status: "open", limit: 1 });
  expect(native.data).toHaveLength(1);
  const incident = native.data[0];
  expect(incident.affected_views).toBe(1);
  expect(incident.sample_size).toBe(1);
  const internalView = (
    await pool.query(
      "SELECT id FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, id],
    )
  ).rows[0].id;
  expect(JSON.stringify(incident)).not.toContain(internalView);
  expect(JSON.stringify(incident)).not.toContain(id);
  const items = [];
  for await (const item of mux.data.incidents.list({
    status: "open",
    limit: 1,
    order_by: "views",
    order_direction: "asc",
  }))
    items.push(item);
  expect(items.map((x) => x.id)).toEqual([incident.id]);
  expect(
    paths.some(
      (url) =>
        url.startsWith("/data/v1/incidents?") &&
        new URL(url, "http://local").searchParams.get("page") === "2",
    ),
  ).toBe(true);
  expect((await mux.data.incidents.retrieve(incident.id)).data).toMatchObject({
    id: incident.id,
    affected_views: 1,
    resolved_at: null,
  });
  expect((await sdk.data.incidents.retrieve(incident.id)).data.id).toBe(
    incident.id,
  );
  expect((await mux.data.incidents.listRelated(incident.id)).data).toEqual([]);
  await sdk.data.alertRules.update(rule.id, {
    ...rule.configuration,
    enabled: false,
    version: 1,
  });
  expect((await sdk.data.incidents.retrieve(incident.id)).data).toMatchObject({
    status: "closed",
    orilla: { resolution_reason: "rule_disabled" },
  });
});
