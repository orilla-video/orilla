import { beforeAll, afterAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  issueOperatorCredential,
  revokeOperatorCredential,
} from "../packages/core/workspace/operator-credentials.js";
import { buildApp } from "../apps/api/src/app.js";
import type { OperatorProvision } from "../packages/contracts/operator.js";
const app = await buildApp(),
  owner = randomUUID(),
  installation = randomUUID();
const limits = {
  max_assets: 5,
  max_active_ingests: 1,
  max_source_bytes: 104857600,
  max_derived_bytes: 209715200,
};
let credential: { id: string; token: string };
const organizations: string[] = [],
  environments: string[] = [];
const headers = () => ({
  authorization: `Bearer ${credential.token}`,
  "x-orilla-installation-id": installation,
});
const payload = (): OperatorProvision => ({
  request_id: randomUUID(),
  organization_name: "Cloud customer",
  environment_name: "Production",
  owner_user_id: owner,
  limits,
});
async function provision(body = payload()) {
  const r = await app.inject({
    method: "POST",
    url: "/operator/v1/provisions",
    headers: headers(),
    payload: body,
  });
  if (r.statusCode === 201) {
    organizations.push(r.json().data.organization_id);
    environments.push(r.json().data.environment_id);
  }
  return r;
}
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  config.administrationMode = "managed";
  config.installationId = installation;
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Core owner','unused')",
    [owner, `${owner}@test.invalid`],
  );
  credential = await issueOperatorCredential("test fixture");
});
afterAll(async () => {
  await app.close();
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    environments,
  ]);
  await pool.query("DELETE FROM organizations WHERE id=ANY($1::uuid[])", [
    organizations,
  ]);
  if (
    (await pool.query("SELECT to_regclass('operator_provisions') AS name"))
      .rows[0].name
  )
    await pool.query(
      "DELETE FROM operator_provisions WHERE installation_id=$1",
      [installation],
    );
  await pool.query(
    "DELETE FROM operator_credentials WHERE installation_id=$1",
    [installation],
  );
  await pool.query("DELETE FROM dashboard_users WHERE id=$1", [owner]);
  await pool.end();
});
it("valid operator credentials expose installation identity without secrets", async () => {
  const r = await app.inject({
    url: "/operator/v1/capabilities",
    headers: headers(),
  });
  expect(r.statusCode).toBe(200);
  expect(r.json().data.installation_id).toBe(installation);
  expect(r.body).not.toContain(credential.token);
  const stored = (
    await pool.query(
      "SELECT token_hash FROM operator_credentials WHERE id=$1",
      [credential.id],
    )
  ).rows[0].token_hash;
  expect(stored).not.toBe(credential.token);
  expect(stored).toHaveLength(64);
});
it("concurrent lost-response retries create exactly one organization and allocation", async () => {
  const body = payload();
  const results = await Promise.all(
    Array.from({ length: 6 }, () => provision(body)),
  );
  for (const r of results) expect(r.statusCode).toBe(201);
  const ids = results.map((r) => r.json().data.environment_id);
  expect(new Set(ids).size).toBe(1);
  const data = results[0].json().data;
  expect(data).toMatchObject({ revision: 1, limits });
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM memberships WHERE organization_id=$1 AND user_id=$2 AND role='admin'",
        [data.organization_id, owner],
      )
    ).rows[0].n,
  ).toBe(1);
  const conflict = await provision({ ...body, environment_name: "Different" });
  expect(conflict.statusCode).toBe(409);
});
it("treats differently cased UUIDs as the same provisioning request and owner", async () => {
  const body = payload();
  const original = await provision(body);
  expect(original.statusCode).toBe(201);
  const replay = await provision({
    ...body,
    request_id: body.request_id.toUpperCase(),
    owner_user_id: owner.toUpperCase(),
  });
  expect(replay.statusCode).toBe(201);
  expect(replay.json().data).toEqual(original.json().data);
  const concurrent = payload();
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      provision({
        ...concurrent,
        request_id:
          index % 2
            ? concurrent.request_id.toUpperCase()
            : concurrent.request_id,
      }),
    ),
  );
  for (const result of results) expect(result.statusCode).toBe(201);
  expect(
    new Set(results.map((result) => result.json().data.environment_id)).size,
  ).toBe(1);
});
it("unknown owners roll back provisioning without storing a successful request", async () => {
  const body = { ...payload(), owner_user_id: randomUUID() };
  const r = await provision(body);
  expect(r.statusCode).toBe(404);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM operator_provisions WHERE request_id=$1",
        [body.request_id],
      )
    ).rows[0].n,
  ).toBe(0);
});
it("allocations are revisioned and preserve the newest quota on stale/conflicting retries", async () => {
  const r = await provision();
  expect(r.statusCode).toBe(201);
  const env = r.json().data.environment_id,
    url = `/operator/v1/environments/${env}/allocation`;
  const desired = { revision: 2, limits: { ...limits, max_assets: 8 } };
  for (let i = 0; i < 2; i++) {
    const a = await app.inject({
      method: "PUT",
      url,
      headers: headers(),
      payload: desired,
    });
    expect(a.statusCode).toBe(200);
    expect(a.json().data).toEqual(desired);
  }
  for (const body of [
    { revision: 1, limits },
    { revision: 2, limits },
  ])
    expect(
      (
        await app.inject({
          method: "PUT",
          url,
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(409);
  expect(
    (
      await pool.query(
        "SELECT max_assets FROM environment_quotas WHERE tenant_id=$1",
        [env],
      )
    ).rows[0].max_assets,
  ).toBe(8);
  expect((await app.inject({ url, headers: headers() })).json().data).toEqual(
    desired,
  );
});
it("rejects foreign installation identity and revoked credentials", async () => {
  expect(
    (
      await app.inject({
        url: "/operator/v1/capabilities",
        headers: { ...headers(), "x-orilla-installation-id": randomUUID() },
      })
    ).statusCode,
  ).toBe(401);
  const other = await issueOperatorCredential("revoke fixture");
  await revokeOperatorCredential(other.id);
  expect(
    (
      await app.inject({
        url: "/operator/v1/capabilities",
        headers: { ...headers(), authorization: `Bearer ${other.token}` },
      })
    ).statusCode,
  ).toBe(401);
});

it("rechecks operator revocation after waiting on a quota lock", async () => {
  const r = await provision();
  expect(r.statusCode).toBe(201);
  const environment = r.json().data.environment_id;
  const ephemeral = await issueOperatorCredential("blocked request");
  const blocker = await pool.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query(
      "SELECT 1 FROM environment_quotas WHERE tenant_id=$1 FOR UPDATE",
      [environment],
    );
    const request = app
      .inject({
        method: "PUT",
        url: `/operator/v1/environments/${environment}/allocation`,
        headers: { ...headers(), authorization: `Bearer ${ephemeral.token}` },
        payload: { revision: 2, limits: { ...limits, max_assets: 9 } },
      })
      .then((r) => r);
    pending = request;
    let waiting = false;
    for (let i = 0; i < 100; i++) {
      waiting = (
        await pool.query(
          "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT q.%') AS waiting",
        )
      ).rows[0].waiting;
      if (waiting) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    await revokeOperatorCredential(ephemeral.id);
    await blocker.query("COMMIT");
    expect((await request).statusCode).toBe(401);
    expect(
      (
        await pool.query(
          "SELECT max_assets FROM environment_quotas WHERE tenant_id=$1",
          [environment],
        )
      ).rows[0].max_assets,
    ).toBe(5);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    await pending;
  }
});
it("a waiting stale allocation cannot overwrite a concurrently confirmed revision", async () => {
  const r = await provision();
  expect(r.statusCode).toBe(201);
  const environment = r.json().data.environment_id;
  const blocker = await pool.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query(
      "SELECT 1 FROM environment_quotas WHERE tenant_id=$1 FOR UPDATE",
      [environment],
    );
    const request = app
      .inject({
        method: "PUT",
        url: `/operator/v1/environments/${environment}/allocation`,
        headers: headers(),
        payload: { revision: 2, limits: { ...limits, max_assets: 9 } },
      })
      .then((r) => r);
    pending = request;
    let waiting = false;
    for (let i = 0; i < 100; i++) {
      waiting = (
        await pool.query(
          "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT q.%') AS waiting",
        )
      ).rows[0].waiting;
      if (waiting) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    await blocker.query(
      "UPDATE environment_quotas SET max_assets=30 WHERE tenant_id=$1",
      [environment],
    );
    await blocker.query(
      "UPDATE operator_allocations SET revision=3,limits=$2 WHERE tenant_id=$1",
      [environment, { ...limits, max_assets: 30 }],
    );
    await blocker.query("COMMIT");
    expect((await request).statusCode).toBe(409);
    expect(
      (
        await pool.query(
          "SELECT max_assets FROM environment_quotas WHERE tenant_id=$1",
          [environment],
        )
      ).rows[0].max_assets,
    ).toBe(30);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    await pending;
  }
});

it("reapplying the schema preserves operator replay receipts and confirmed limits", async () => {
  const body = payload(),
    first = await provision(body);
  expect(first.statusCode).toBe(201);
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  const retry = await provision(body);
  expect(retry.statusCode).toBe(201);
  expect(retry.json().data).toEqual(first.json().data);
});
it("rejects malformed allocations without changing existing limits", async () => {
  const r = await provision();
  expect(r.statusCode).toBe(201);
  const url = `/operator/v1/environments/${r.json().data.environment_id}/allocation`;
  for (const body of [
    { revision: 0, limits },
    { revision: 2, limits: { ...limits, max_assets: -1 } },
    {
      revision: 2,
      limits: { ...limits, max_source_bytes: Number.MAX_SAFE_INTEGER + 1 },
    },
    { revision: 2, limits: { ...limits, extra: 1 } },
  ]) {
    expect(
      (
        await app.inject({
          method: "PUT",
          url,
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(400);
  }
  expect((await app.inject({ url, headers: headers() })).json().data).toEqual({
    revision: 1,
    limits,
  });
});
it("audits confirmed and rejected operator mutations without credential contents", async () => {
  const r = await provision();
  expect(r.statusCode).toBe(201);
  const target = r.json().data.environment_id;
  const conflict = await app.inject({
    method: "PUT",
    url: `/operator/v1/environments/${target}/allocation`,
    headers: headers(),
    payload: { revision: 1, limits: { ...limits, max_assets: 99 } },
  });
  expect(conflict.statusCode).toBe(409);
  const audit = (
    await pool.query(
      "SELECT * FROM operator_audit WHERE target_id=$1 ORDER BY id",
      [target],
    )
  ).rows;
  expect(audit.map((row) => row.outcome)).toContain("failed");
  expect(audit.map((row) => row.outcome)).toContain("applied");
  expect(JSON.stringify(audit)).not.toContain(credential.token);
});
