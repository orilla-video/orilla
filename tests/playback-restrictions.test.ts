import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { pool } from "../packages/core/infrastructure/db.js";

const app = await buildApp(),
  tenants = [randomUUID(), randomUUID(), randomUUID()];
const tokens = tenants.map(() => ({
  id: randomUUID(),
  secret: randomBytes(24).toString("hex"),
}));
let clients: Mux[];
const body = { referrer: { allowed_domains: ["example.com"] }, user_agent: {} };
beforeAll(async () => {
  for (const [i, id] of tenants.entries()) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Playback restriction tests",
    ]);
    await pool.query(
      "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,$4)",
      [
        tokens[i].id,
        id,
        hashSecret(tokens[i].secret),
        ["video:read", "video:write"],
      ],
    );
  }
  const baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  clients = tokens.map(
    (t) =>
      new Mux({ baseURL, tokenId: t.id, tokenSecret: t.secret, maxRetries: 0 }),
  );
});
afterAll(async () => {
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
  await app.close();
  await pool.end();
});
const headers = (i = 0) => ({
  authorization:
    "Basic " +
    Buffer.from(tokens[i].id + ":" + tokens[i].secret).toString("base64"),
});
const raw = (
  payload: unknown,
  path = "/video/v1/playback-restrictions",
  method: "POST" | "PUT" = "POST",
) =>
  app.inject({
    method,
    url: path,
    headers: { ...headers(), "content-type": "application/json" },
    payload: JSON.stringify(payload),
  });

it("official SDK creates normalized domains, lists pages, retrieves and deletes without crossing environments", async () => {
  const r = await clients[0].video.playbackRestrictions.create({
    referrer: {
      allowed_domains: ["EXAMPLE.com.", "*.BÜCHER.example", "EXAMPLE.com"],
    },
    user_agent: {},
  });
  expect(r.referrer).toEqual({
    allowed_domains: ["example.com", "*.xn--bcher-kva.example"],
    allow_no_referrer: false,
  });
  expect(r.user_agent).toEqual({
    allow_no_user_agent: true,
    allow_high_risk_user_agent: true,
  });
  expect(r.created_at).toMatch(/^\d+$/);
  expect(Number(r.updated_at)).toBeGreaterThanOrEqual(Number(r.created_at));
  expect((await clients[0].video.playbackRestrictions.retrieve(r.id)).id).toBe(
    r.id,
  );
  const second = await clients[0].video.playbackRestrictions.create(body);
  const firstPage = await clients[0].video.playbackRestrictions.list({
      page: 1,
      limit: 1,
    }),
    nextPage = await clients[0].video.playbackRestrictions.list({
      page: 2,
      limit: 1,
    });
  expect(firstPage.data).toHaveLength(1);
  expect(nextPage.data).toHaveLength(1);
  expect(firstPage.data[0].id).not.toBe(nextPage.data[0].id);
  expect((await clients[1].video.playbackRestrictions.list()).data).toEqual([]);
  await expect(
    clients[1].video.playbackRestrictions.retrieve(r.id),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    clients[1].video.playbackRestrictions.delete(r.id),
  ).rejects.toMatchObject({ status: 404 });
  await clients[0].video.playbackRestrictions.delete(r.id);
  await expect(
    clients[0].video.playbackRestrictions.retrieve(r.id),
  ).rejects.toMatchObject({ status: 404 });
  await clients[0].video.playbackRestrictions.delete(second.id);
});

it("accepts either policy block and makes omitted settings explicit", async () => {
  const ref = await raw({ referrer: { allowed_domains: [] } });
  expect(ref.statusCode).toBe(201);
  expect(ref.json().data).toMatchObject({
    referrer: { allowed_domains: [], allow_no_referrer: false },
    user_agent: { allow_no_user_agent: true, allow_high_risk_user_agent: true },
  });
  const ua = await raw({ user_agent: { allow_no_user_agent: false } });
  expect(ua.statusCode).toBe(201);
  expect(ua.json().data).toMatchObject({
    referrer: { allowed_domains: ["*"], allow_no_referrer: true },
    user_agent: {
      allow_no_user_agent: false,
      allow_high_risk_user_agent: true,
    },
  });
});

it("replaces referrer defaults and independent simultaneous PUTs preserve both policies", async () => {
  const r = await clients[0].video.playbackRestrictions.create({
    ...body,
    referrer: { allowed_domains: ["example.com"], allow_no_referrer: true },
  });
  await Promise.all([
    clients[0].video.playbackRestrictions.updateReferrer(r.id, {
      allowed_domains: ["*.allowed.example"],
    }),
    clients[0].video.playbackRestrictions.updateUserAgent(r.id, {
      allow_no_user_agent: false,
      allow_high_risk_user_agent: false,
    }),
  ]);
  expect(
    await clients[0].video.playbackRestrictions.retrieve(r.id),
  ).toMatchObject({
    referrer: {
      allowed_domains: ["*.allowed.example"],
      allow_no_referrer: false,
    },
    user_agent: {
      allow_no_user_agent: false,
      allow_high_risk_user_agent: false,
    },
  });
  await expect(
    clients[1].video.playbackRestrictions.updateReferrer(r.id, {
      allowed_domains: ["*"],
    }),
  ).rejects.toMatchObject({ status: 404 });
});

it.each([
  "https://example.com",
  "example.com:443",
  "user@example.com",
  "example.com/path",
  "a.*.example.com",
  "*.*.example.com",
  "example..com",
  "-bad.example",
  "127.0.0.1",
  "[::1]",
  "example.com\\evil",
  " example.com",
  "example%2ecom",
])("rejects ambiguous hostname syntax %s", async (domain) => {
  const response = await raw({
    ...body,
    referrer: { allowed_domains: [domain] },
  });
  expect(response.statusCode).toBe(400);
});

it.each([
  {},
  { referrer: {} },
  { referrer: { allowed_domains: ["*", "example.com"] } },
  { referrer: { allowed_domains: ["example.com"], extra: true } },
  { user_agent: { allow_no_user_agent: "false" } },
  { user_agent: { unknown: true } },
  {
    referrer: {
      allowed_domains: Array.from({ length: 11 }, (_, i) => `a${i}.example`),
    },
  },
  { referrer: { allowed_domains: "example.com" } },
  { user_agent: { allow_no_user_agent: null } },
])("rejects unsupported or unbounded bodies %#", async (payload) => {
  expect((await raw(payload)).statusCode).toBe(400);
});

it("requires compatible authentication and distinguishes read and write scopes", async () => {
  expect((await app.inject("/video/v1/playback-restrictions")).statusCode).toBe(
    401,
  );
  await pool.query("UPDATE access_tokens SET scopes=$2 WHERE id=$1", [
    tokens[1].id,
    ["video:read"],
  ]);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/video/v1/playback-restrictions",
        headers: headers(1),
        payload: body,
      })
    ).statusCode,
  ).toBe(403);
  expect((await clients[1].video.playbackRestrictions.list()).data).toEqual([]);
});

it("concurrent admission cannot create more than100 restrictions in an environment", async () => {
  const sdk = clients[2].video.playbackRestrictions;
  for (let i = 0; i < 99; i++) await sdk.create(body);
  const pair = await Promise.allSettled([sdk.create(body), sdk.create(body)]);
  expect(pair.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(pair.find((r) => r.status === "rejected")).toMatchObject({
    reason: { status: 429 },
  });
  expect((await sdk.list({ limit: 100 })).data).toHaveLength(100);
  const old = (
    pair.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{
      id: string;
    }>
  ).value.id;
  await sdk.delete(old);
  expect((await sdk.create(body)).id).toBeTruthy();
});
