import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { deletePrefix } from "../packages/core/infrastructure/storage.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import { invalidateViewExportDays } from "../apps/api/src/modules/analytics/export-state.js";
import { renderDataViewExport } from "../apps/worker/src/jobs/data-exports.js";
import { Orilla } from "../packages/sdk/src/index.js";
import { parseCsv } from "./helpers/parse-csv.js";

const app = await buildApp(),
  tenant = randomUUID(),
  token = randomUUID(),
  secret = randomUUID(),
  date = new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  priorUrl = config.publicUrl;
const seen: Array<{ path: string; authorized: boolean }> = [];
let client: Orilla, mux: Mux, baseURL: string;
beforeAll(async () => {
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data view export SDK fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [token, digest(secret), tenant, ["data:read"]],
  );
  await transaction((db) =>
    invalidateViewExportDays(db, [{ tenantId: tenant, date }]),
  );
  const day = (
    await pool.query("SELECT * FROM data_view_exports WHERE tenant_id=$1", [
      tenant,
    ])
  ).rows[0];
  await renderDataViewExport({
    exportId: day.id,
    generation: day.requested_generation,
  });
  app.addHook("onRequest", async (req) => {
    seen.push({
      path: req.url.split("?")[0],
      authorized: Boolean(req.headers.authorization),
    });
  });
  baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  config.publicUrl = baseURL;
  client = new Orilla({ baseURL, tokenId: token, tokenSecret: secret });
  mux = new Mux({
    baseURL,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
});
afterAll(async () => {
  config.publicUrl = priorUrl;
  await app.close();
  await deletePrefix("data-view-exports/" + tenant + "/");
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await pool.query("DELETE FROM data_view_export_files WHERE tenant_id=$1", [
    tenant,
  ]);
  await pool.end();
});

it("the owned SDK preserves the real daily export envelope and owned immutable file metadata", async () => {
  const response = await client.data.exports.listVideoViews({
    timeoutMs: 5000,
  });
  expect(response).toMatchObject({
    total_row_count: 1,
    data: [
      {
        export_date: date,
        files: [
          {
            type: "csv",
            version: 1,
            schema_id: "orilla.data.views.v1",
            row_count: 0,
          },
        ],
      },
    ],
    meta: { scope: "environment", timezone: "UTC" },
  });
  const f = response.data[0].files[0];
  expect(f.revision_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(f.download_expires_at).toBeTruthy();
  expect(response.timeframe).toEqual([
    Date.parse(date + "T00:00:00Z") / 1000,
    Date.parse(date + "T00:00:00Z") / 1000 + 86400,
  ]);
});

it("the actual pinned Mux SDK discovers the same real local artifacts without automatically fetching a download", async () => {
  const before = seen.length,
    response = await mux.data.exports.listVideoViews();
  expect(response.data).toHaveLength(1);
  expect(response.data[0].export_date).toBe(date);
  expect(response.data[0].files[0]).toMatchObject({ type: "csv", version: 1 });
  expect(seen.slice(before)).toEqual([
    { path: "/data/v1/exports/views", authorized: true },
  ]);
});

it("downloads with plain fetch and the signed grant alone, without forwarding SDK API credentials", async () => {
  const catalog = await client.data.exports.listVideoViews(),
    response = await fetch(catalog.data[0].files[0].path);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-encoding")).toBeNull();
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(parseCsv(gunzipSync(bytes).toString())).toHaveLength(1);
  expect(
    seen.filter((request) => request.path.startsWith("/data-export/")),
  ).toEqual([
    { path: expect.stringContaining("/data-export/"), authorized: false },
  ]);
});

it("honors AbortSignal and surfaces discovery permission errors through the owned SDK", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    client.data.exports.listVideoViews({ signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  const denied = new Orilla({
    baseURL,
    tokenId: token,
    tokenSecret: "invalid-fixture-secret",
  });
  await expect(denied.data.exports.listVideoViews()).rejects.toMatchObject({
    status: 401,
    type: "unauthorized",
  });
});
