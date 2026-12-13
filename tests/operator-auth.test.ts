import { readFile } from "node:fs/promises";
import { beforeAll, afterAll, expect, it } from "vitest";
import { buildApp } from "../apps/api/src/app.js";
import { config } from "../packages/core/infrastructure/config.js";
import { pool } from "../packages/core/infrastructure/db.js";
const app = await buildApp();
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
afterAll(async () => {
  config.administrationMode = "standalone";
  await app.close();
  await pool.end();
});
it("does not expose an operator API on standalone installations", async () => {
  config.administrationMode = "standalone";
  expect(
    (await app.inject({ url: "/operator/v1/capabilities" })).statusCode,
  ).toBe(404);
});
it("managed operator API rejects missing, tenant and wrong bearer credentials", async () => {
  config.administrationMode = "managed";
  for (const authorization of [
    undefined,
    "Bearer customer-token",
    "Bearer unknown-operator-token",
  ]) {
    const r = await app.inject({
      url: "/operator/v1/capabilities",
      headers: authorization ? { authorization } : {},
    });
    expect(r.statusCode).toBe(401);
    expect(r.json().code).toBe("OPERATOR_UNAUTHORIZED");
  }
});

it("standalone operator mutations stay absent even for malformed bodies", async () => {
  config.administrationMode = "standalone";
  const r = await app.inject({
    method: "POST",
    url: "/operator/v1/provisions",
    payload: {},
  });
  expect(r.statusCode).toBe(404);
});
it("managed operator authentication precedes input validation", async () => {
  config.administrationMode = "managed";
  const r = await app.inject({
    method: "POST",
    url: "/operator/v1/provisions",
    payload: {},
  });
  expect(r.statusCode).toBe(401);
});
