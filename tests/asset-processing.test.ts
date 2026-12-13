import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";

const app = await buildApp(),
  tenants = [randomUUID(), randomUUID()];
const keys = [randomUUID(), randomUUID()];
const instant = Date.parse("2026-10-17T23:30:00Z");
const headers = { authorization: "Bearer " + keys[0] };
const claim = randomUUID();
beforeAll(async () => {
  vi.spyOn(Date, "now").mockReturnValue(instant);
  for (let i = 0; i < tenants.length; i++) {
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Processing state fixture')",
      [tenants[i]],
    );
    await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
      createHash("sha256").update(keys[i]).digest("hex"),
      tenants[i],
    ]);
  }
});
afterAll(async () => {
  await app.close();
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
  await pool.end();
  vi.restoreAllMocks();
});
async function asset(
  status: string,
  token: string | null,
  updated: number | null,
  owner = 0,
) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,processing_token,processing_started_at,source_key,source_size)
    VALUES($1,$2,$3,'Processing fixture','fixture.mp4',$4,$5,$6,$7,0)`,
    [
      id,
      tenants[owner],
      randomUUID(),
      status,
      token,
      updated === null ? null : new Date(updated),
      `unwritten/${id}`,
    ],
  );
  return id;
}
it.each([
  ["unclaimed", null, null, "queued"],
  ["fresh claim", claim, instant - 1000, "running"],
  ["lease boundary", claim, instant - 300000, "running"],
  ["stale claim", claim, instant - 300001, "recovering"],
  ["undated claim", claim, null, "recovering"],
  ["future clock", claim, instant + 60000, "recovering"],
  ["released claim", null, instant - 600000, "queued"],
] as const)(
  "reports %s without disclosing the private lease token",
  async (_name, token, updated, phase) => {
    const id = await asset("processing", token, updated);
    const response = await app.inject({ url: `/v1/assets/${id}`, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json().processing).toEqual({
      phase,
      checked_at: new Date(instant).toISOString(),
      last_update_at: updated === null ? null : new Date(updated).toISOString(),
    });
    expect(response.body).not.toContain(claim);
    expect(response.json()).not.toHaveProperty("processing_token");
    expect(response.json().status).toBe("processing");
  },
);
it.each(["ready", "uploading", "errored"])(
  "keeps processing details absent for %s assets",
  async (status) => {
    const id = await asset(status, claim, instant);
    const response = await app.inject({ url: `/v1/assets/${id}`, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json().processing).toBeNull();
  },
);
it("includes the same state in the paginated native list and keeps other environments private", async () => {
  const own = await asset("processing", null, null),
    other = await asset("processing", claim, instant, 1);
  const response = await app.inject({ url: "/v1/assets?limit=50", headers });
  expect(response.statusCode).toBe(200);
  expect(
    response.json().data.find((row: { id: string }) => row.id === own)
      .processing.phase,
  ).toBe("queued");
  expect(response.body).not.toContain(other);
  expect(
    (await app.inject({ url: `/v1/assets/${other}`, headers })).statusCode,
  ).toBe(404);
});
