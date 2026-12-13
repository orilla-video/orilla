import { beforeAll, afterAll, it, expect } from "vitest";
import { generateKeyPairSync, randomUUID, randomBytes } from "node:crypto";
import { SignJWT, importPKCS8 } from "jose";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
const app = await buildApp();
const tenant = randomUUID(),
  asset = randomUUID(),
  pub = randomBytes(24).toString("base64url"),
  signed = randomBytes(24).toString("base64url"),
  keyId = randomUUID();
const pair = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const key = await importPKCS8(pair.privateKey, "RS256");
const sign = (
  aud = "v",
  sub = signed,
  exp = Math.floor(Date.now() / 1000) + 600,
) =>
  new SignJWT({ kid: keyId })
    .setProtectedHeader({ alg: "RS256" })
    .setAudience(aud)
    .setSubject(sub)
    .setExpirationTime(exp)
    .sign(key);
beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Embed descriptor tests",
  ]);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Private administrative title','source.mp4','ready','secret/source',1)",
    [asset, tenant, randomUUID()],
  );
  for (const [id, policy] of [
    [pub, "public"],
    [signed, "signed"],
  ])
    await pool.query(
      "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,$3)",
      [id, asset, policy],
    );
  await pool.query(
    "INSERT INTO signing_keys(id,tenant_id,public_key) VALUES($1,$2,$3)",
    [keyId, tenant, pair.publicKey],
  );
});
afterAll(async () => {
  await app.close();
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await pool.end();
});
it("exposes only a minimal viewer descriptor with public CORS and no cache", async () => {
  const response = await app.inject({
    url: `/playback/${pub}`,
    headers: { origin: "https://external.example" },
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers["access-control-allow-origin"]).toBe("*");
  expect(response.headers["cache-control"]).toContain("no-store");
  expect(Object.keys(response.json()).sort()).toEqual([
    "playbackId",
    "posterUrl",
    "storyboardUrl",
    "textTracks",
    "url",
  ]);
  expect(response.json()).toMatchObject({ playbackId: pub, textTracks: [] });
  expect(response.body).not.toContain("Private administrative");
  expect(response.body).not.toContain("secret/source");
});
it("allows the explicit loopback collector in iframe CSP without a wildcard or third-party beacon host", async () => {
  const original = config.publicUrl;
  try {
    config.publicUrl = "http://127.0.0.1:4321";
    const response = await app.inject("/embed/" + pub);
    expect(response.statusCode).toBe(200);
    const connect = String(response.headers["content-security-policy"])
      .split(";")
      .find((part) => part.trim().startsWith("connect-src"))!;
    expect(connect).toContain("http://localhost:4321");
    expect(connect).not.toContain("*");
    expect(connect).not.toContain("mux");
  } finally {
    config.publicUrl = original;
  }
});
it("requires a video grant and never substitutes it for image grants", async () => {
  expect((await app.inject(`/playback/${signed}`)).statusCode).toBe(401);
  const token = await sign();
  const response = await app.inject(
    `/playback/${signed}?playback-token=${token}`,
  );
  expect(response.statusCode).toBe(200);
  expect(response.json().url).toContain(token);
  expect(Date.parse(response.json().expiresAt)).toBeGreaterThan(Date.now());
  expect(response.json()).not.toHaveProperty("posterUrl");
  expect(response.json()).not.toHaveProperty("storyboardUrl");
  for (const bad of [
    await sign("t"),
    await sign("v", pub),
    await sign("v", signed, 1),
  ])
    expect(
      (await app.inject(`/playback/${signed}?playback-token=${bad}`))
        .statusCode,
    ).toBe(401);
  const thumbnail = await sign("t"),
    storyboard = await sign("s");
  const full = await app.inject(
    `/playback/${signed}?playback-token=${token}&thumbnail-token=${thumbnail}&storyboard-token=${storyboard}`,
  );
  expect(full.statusCode).toBe(200);
  expect(full.json().posterUrl).toContain(thumbnail);
  expect(full.json().storyboardUrl).toContain(storyboard);
  expect(
    (
      await app.inject(
        `/playback/${signed}?playback-token=${token}&thumbnail-token=${storyboard}`,
      )
    ).statusCode,
  ).toBe(401);
});
it("rejects ambiguous parameters and tokens on public playback including HLS", async () => {
  for (const q of [
    "playback-token=x",
    "thumbnail-token=x",
    "storyboard-token=x",
    "src=https://example.com",
    "playback-token=x&playback-token=y",
    "playback-token=",
  ])
    expect((await app.inject(`/playback/${pub}?${q}`)).statusCode).toBe(400);
  for (const path of [`/stream/${pub}.m3u8`, `/stream/${pub}/segment.m4s`])
    expect((await app.inject(`${path}?token=x`)).statusCode).toBe(400);
});
it("honors key revocation, asset state and playback ID removal", async () => {
  const token = await sign();
  await pool.query("DELETE FROM signing_keys WHERE id=$1", [keyId]);
  expect(
    (await app.inject(`/playback/${signed}?playback-token=${token}`))
      .statusCode,
  ).toBe(401);
  await pool.query("UPDATE assets SET status='deleting' WHERE id=$1", [asset]);
  expect((await app.inject(`/playback/${pub}`)).statusCode).toBe(404);
  await pool.query("UPDATE assets SET status='ready' WHERE id=$1", [asset]);
  await pool.query("DELETE FROM playback_ids WHERE id=$1", [pub]);
  expect((await app.inject(`/playback/${pub}`)).statusCode).toBe(404);
});
