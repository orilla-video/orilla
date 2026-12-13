import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import type { PoolClient } from "pg";
import { config } from "../infrastructure/config.js";
export type MasterClaims = {
  assetId: string;
  tenantId: string;
  generation: number;
  exportId: string;
  exportGeneration: number;
};
export async function createMasterGrant(
  claims: MasterClaims,
  expiresAt: number,
) {
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience("master")
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(new TextEncoder().encode(config.signingSecret));
}
export async function verifyMasterGrant(token: string): Promise<MasterClaims> {
  const { payload } = await jwtVerify(
    token,
    new TextEncoder().encode(config.signingSecret),
    { algorithms: ["HS256"], audience: "master", requiredClaims: ["exp"] },
  );
  for (const k of ["assetId", "tenantId", "exportId"])
    if (
      typeof payload[k] !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        payload[k] as string,
      )
    )
      throw new Error("Invalid master grant");
  for (const k of ["generation", "exportGeneration"])
    if (!Number.isInteger(payload[k]) || Number(payload[k]) < 1)
      throw new Error("Invalid master grant");
  return payload as MasterClaims;
}
export async function masterEvent(db: PoolClient, id: string, event: string) {
  await db.query(
    `SELECT queue_compatible_event(a.tenant_id,$2,'asset',a.id::text,compatible_asset_data(a.id))
 FROM master_exports m JOIN assets a ON a.id=m.asset_id WHERE m.id=$1 AND a.mux_managed`,
    [id, event],
  );
}
/** Caller holds the asset lock, or has just inserted that asset. */
export async function requestMaster(
  db: PoolClient,
  assetId: string,
  access: "temporary" | "none",
) {
  const parent = (
    await db.query("SELECT generation FROM assets WHERE id=$1", [assetId])
  ).rows[0];
  const current = (
    await db.query(
      "SELECT *,expires_at<=now() AS expired FROM master_exports WHERE asset_id=$1 AND status NOT IN ('deleting','deleted') FOR UPDATE",
      [assetId],
    )
  ).rows[0];
  if (
    current &&
    access === "temporary" &&
    !current.expired &&
    current.asset_generation === parent.generation &&
    current.status !== "errored"
  )
    return current.id as string;
  if (current) {
    const row = (
      await db.query(
        "UPDATE master_exports SET status='deleting',generation=generation+1,url=NULL WHERE id=$1 RETURNING generation",
        [current.id],
      )
    ).rows[0];
    await db.query(
      "INSERT INTO master_outbox(export_id,kind,generation) VALUES($1,'master-cleanup',$2)",
      [current.id, row.generation],
    );
    await masterEvent(db, current.id, "video.asset.master.deleted");
  }
  if (access === "none") return;
  const id = randomUUID();
  await db.query(
    "INSERT INTO master_exports(id,asset_id,asset_generation) VALUES($1,$2,$3)",
    [id, assetId, parent.generation],
  );
  await db.query(
    "INSERT INTO master_outbox(export_id,kind,generation) VALUES($1,'master-render',1)",
    [id],
  );
  await masterEvent(db, id, "video.asset.master.preparing");
  return id;
}
