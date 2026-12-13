import { beforeAll, beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import Mux from "@mux/ts";
import { Orilla } from "../packages/sdk/src/index.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { buildApp } from "../apps/api/src/app.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
const app = await buildApp(),
  paths: string[] = [];
let tenant: string,
  token: string,
  reader: string,
  secret: string,
  baseURL: string,
  sdk: Orilla,
  readonly: Orilla,
  mux: Mux;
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
  reader = randomUUID();
  secret = randomUUID();
  paths.length = 0;
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data annotations SDK fixture')",
    [tenant],
  );
  for (const [id, scopes] of [
    [token, ["data:read", "data:write"]],
    [reader, ["data:read"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,$4)",
      [id, tenant, digest(secret), scopes],
    );
  sdk = new Orilla({ baseURL, tokenId: token, tokenSecret: secret });
  readonly = new Orilla({ baseURL, tokenId: reader, tokenSecret: secret });
  mux = new Mux({
    baseURL,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
});
afterEach(() => pool.query("DELETE FROM tenants WHERE id=$1", [tenant]));
afterAll(async () => {
  await app.close();
  await pool.end();
});

it("owns typed annotation CRUD, creation retry keys and version conflicts while preserving reader restrictions", async () => {
  const input = {
    date: Math.floor(Date.now() / 1000) - 60,
    note: "Despliegue 🎥",
    sub_property_id: "frontend",
    request_id: randomUUID(),
  };
  const created = await sdk.data.annotations.create(input),
    retry = await sdk.data.annotations.create(input);
  expect(retry.id).toBe(created.id);
  expect(created.orilla.version).toBe(1);
  expect((await sdk.data.annotations.list()).data).toHaveLength(1);
  expect((await sdk.data.annotations.retrieve(created.id)).date).toBe(
    new Date(input.date * 1000).toISOString(),
  );
  await expect(
    readonly.data.annotations.update(created.id, {
      date: input.date,
      note: "Forbidden",
      version: 1,
    }),
  ).rejects.toMatchObject({ status: 403 });
  const updated = await sdk.data.annotations.update(created.id, {
    date: input.date,
    note: "Nueva versión",
    sub_property_id: "",
    version: 1,
  });
  expect(updated.orilla.version).toBe(2);
  expect(updated.sub_property_id).toBeNull();
  await expect(
    sdk.data.annotations.update(created.id, {
      date: input.date,
      note: "Stale",
      version: 1,
    }),
  ).rejects.toMatchObject({ status: 409, type: "version_conflict" });
  expect(
    await sdk.data.annotations.delete(created.id, updated.orilla.version),
  ).toBeUndefined();
  expect((await sdk.data.annotations.list()).data).toEqual([]);
});

it("actual Mux SDK writes and reads real local annotations, uses an empty terminal page and accepts DELETE204", async () => {
  const date = Math.floor(Date.now() / 1000) - 60;
  const first = await mux.data.annotations.create({
    date,
    note: "Versión 🎥\n<script>literal</script>",
    sub_property_id: "curso-1",
  });
  const second = await mux.data.annotations.create({
    date: date + 1,
    note: "Second",
  });
  expect(first).toMatchObject({
    date: new Date(date * 1000).toISOString(),
    sub_property_id: "curso-1",
  });
  expect((await mux.data.annotations.retrieve(first.id)).note).toContain(
    "<script>literal</script>",
  );
  const patched = await mux.data.annotations.update(first.id, {
    date,
    note: "Cambio confirmado",
  });
  expect(patched.note).toBe("Cambio confirmado");
  expect(patched.sub_property_id).toBe("curso-1");
  const seen = [];
  for await (const value of mux.data.annotations.list({
    limit: 1,
    order_direction: "asc",
    timeframe: [String(date), String(date + 2)],
  }))
    seen.push(value.id);
  expect(seen).toEqual([first.id, second.id]);
  expect(paths.some((path) => path.includes("page=3"))).toBe(true);
  expect(paths.some((path) => path.includes("timeframe%5B%5D="))).toBe(true);
  const page = await mux.data.annotations.list({ page: 3, limit: 1 });
  expect(page.data).toEqual([]);
  expect(await mux.data.annotations.delete(first.id)).toBeNull();
  await expect(mux.data.annotations.retrieve(first.id)).rejects.toMatchObject({
    status: 404,
  });
});
