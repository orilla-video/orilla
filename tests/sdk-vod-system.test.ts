import { beforeAll, afterAll, it, expect } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { pool } from "../packages/core/infrastructure/db.js";
const app = await buildApp(),
  org = randomUUID(),
  tenants = [randomUUID(), randomUUID(), randomUUID()];
const scopes = [
  [],
  ["video:read"],
  ["video:read", "video:write", "system:read", "system:write"],
  ["system:read"],
  ["video:read", "video:write", "system:read", "system:write"],
  ["video:read"],
];
const tokens = scopes.map((permissions, i) => ({
  id: randomUUID(),
  secret: randomBytes(24).toString("hex"),
  permissions,
  tenant: tenants[i === 4 ? 1 : i === 5 ? 2 : 0],
}));
let clients: Mux[];
const auth = (i: number) => ({
  authorization:
    "Basic " +
    Buffer.from(`${tokens[i].id}:${tokens[i].secret}`).toString("base64"),
});
beforeAll(async () => {
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
    org,
    "SDK organization",
  ]);
  for (const [i, id] of tenants.entries()) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      `Tenant ${i}`,
    ]);
    if (i < 2)
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
        [id, org, `SDK environment ${i}`],
      );
  }
  for (const [i, t] of tokens.entries())
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes,name) VALUES($1,$2,$3,$4,$5)",
      [t.id, hashSecret(t.secret), t.tenant, t.permissions, `SDK token ${i}`],
    );
  const baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  clients = tokens.map(
    (t) =>
      new Mux({ tokenId: t.id, tokenSecret: t.secret, baseURL, maxRetries: 0 }),
  );
});
afterAll(async () => {
  await app.close();
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
  await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
  await pool.end();
});
it("official SDK whoami returns actual token identity even with no product permissions", async () => {
  for (const i of [0, 1, 2, 4]) {
    const identity = await clients[i].system.utilities.whoami();
    expect(identity).toEqual({
      access_token_name: `SDK token ${i}`,
      permissions: scopes[i],
      environment_id: tokens[i].tenant,
      environment_name: `SDK environment ${i === 4 ? 1 : 0}`,
      environment_type: "production",
      organization_id: org,
      organization_name: "SDK organization",
    });
    expect(JSON.stringify(identity).includes(tokens[i].secret)).toBe(false);
  }
  const queried = await app.inject({
    url: "/system/v1/whoami?ignored=1",
    headers: auth(0),
  });
  expect(queried.statusCode).toBe(200);
  expect(queried.headers["cache-control"]).toBe("no-store");
  expect(
    (await app.inject({ url: "/system/v1/signing-keys", headers: auth(0) }))
      .statusCode,
  ).toBe(403);
  expect(await clients[5].system.utilities.whoami()).toEqual({
    access_token_name: "SDK token 5",
    permissions: ["video:read"],
    environment_id: tenants[2],
    environment_name: "Tenant 2",
    environment_type: "production",
    organization_id: "",
    organization_name: "",
  });
});
it("whoami rejects missing Bearer invalid and revoked credentials without widening System authorization", async () => {
  for (const headers of [
    {},
    { authorization: "Bearer wrong" },
    {
      authorization: "Basic " + Buffer.from("absent:wrong").toString("base64"),
    },
  ])
    expect(
      (await app.inject({ url: "/system/v1/whoami", headers })).statusCode,
    ).toBe(401);
  await pool.query("UPDATE access_tokens SET revoked_at=now() WHERE id=$1", [
    tokens[0].id,
  ]);
  try {
    expect(
      (await app.inject({ url: "/system/v1/whoami", headers: auth(0) }))
        .statusCode,
    ).toBe(401);
  } finally {
    await pool.query("UPDATE access_tokens SET revoked_at=NULL WHERE id=$1", [
      tokens[0].id,
    ]);
  }
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/system/v1/whoami",
        headers: auth(1),
      })
    ).statusCode,
  ).toBe(403);
});
it("legacy signing namespace shares keys with System CRUD and never returns a private key on reads", async () => {
  const created = await clients[2].post<{
    data: { id: string; private_key: string };
  }>("/video/v1/signing-keys");
  expect(created.data.private_key).toBeTruthy();
  const current = await clients[2].system.signingKeys.retrieve(created.data.id);
  expect(current.id).toBe(created.data.id);
  expect(current).not.toHaveProperty("private_key");
  const legacy = await clients[2].get<{ data: { id: string }[] }>(
    "/video/v1/signing-keys",
  );
  expect(legacy.data.map((k) => k.id)).toContain(created.data.id);
  expect(legacy.data.some((k) => "private_key" in k)).toBe(false);
  for (const path of [
    `/video/v1/signing-keys/${created.data.id}`,
    `/system/v1/signing-keys/${created.data.id}`,
  ])
    expect((await app.inject({ url: path, headers: auth(4) })).statusCode).toBe(
      404,
    );
  await clients[2].delete(`/video/v1/signing-keys/${created.data.id}`);
  await expect(
    clients[2].system.signingKeys.retrieve(created.data.id),
  ).rejects.toMatchObject({ status: 404 });
  const system = await clients[2].system.signingKeys.create();
  const retrieved = await clients[2].get<{ data: { id: string } }>(
    `/video/v1/signing-keys/${system.id}`,
  );
  expect(retrieved.data.id).toBe(system.id);
  expect(retrieved.data).not.toHaveProperty("private_key");
  await clients[2].system.signingKeys.delete(system.id!);
  await expect(
    clients[2].get(`/video/v1/signing-keys/${system.id}`),
  ).rejects.toMatchObject({ status: 404 });
});
it("legacy signing aliases retain video product scopes and validate pagination", async () => {
  expect(
    (await app.inject({ url: "/video/v1/signing-keys", headers: auth(1) }))
      .statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/video/v1/signing-keys",
        headers: auth(1),
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (await app.inject({ url: "/video/v1/signing-keys", headers: auth(3) }))
      .statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        url: "/video/v1/signing-keys?page=0",
        headers: auth(2),
      })
    ).statusCode,
  ).toBe(400);
});
