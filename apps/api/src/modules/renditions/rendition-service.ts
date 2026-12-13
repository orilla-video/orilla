import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import {
  insertRenditions,
  renditionEvent,
  validateStaticRequests,
} from "../../../../../packages/core/assets/renditions.js";
import type { StaticRequest } from "../../../../../packages/contracts/mux.js";
import type { Asset } from "../../../../../packages/core/types.js";
import { apiError } from "../../shared/auth.js";
const parentSql = (compatibleOnly = false) =>
  `SELECT id,status FROM assets WHERE id=$1 AND tenant_id=$2 ${compatibleOnly ? "AND mux_managed" : ""} AND status NOT IN ('deleted','deleting') FOR UPDATE`;
export const downloadStem = (title: string, resolution: string) =>
  (title
    .replace(/\.(mp4|m4a)$/i, "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 160) || "video") +
  "-" +
  resolution;
export async function listRenditions(tenant: string, assetId: string) {
  const parent = await pool.query(
    "SELECT title,status FROM assets WHERE id=$1 AND tenant_id=$2 AND status NOT IN ('deleted','deleting')",
    [assetId, tenant],
  );
  if (!parent.rowCount) throw apiError(404, "not_found", "Video not found.");
  const result = await pool.query(
    `SELECT compatible_static_data(r.id)||jsonb_build_object('status',r.status,'error_code',r.error_code) AS data,
 (SELECT p.id FROM playback_ids p WHERE p.asset_id=r.asset_id AND p.policy='public' ORDER BY p.created_at,p.id LIMIT 1) AS public_id
 FROM static_renditions r WHERE asset_id=$1 AND r.status<>'deleted' ORDER BY r.created_at,r.id`,
    [assetId],
  );
  return result.rows.map(({ data, public_id }) => ({
    ...data,
    ...(public_id &&
    data.status === "ready" &&
    parent.rows[0].status === "ready"
      ? {
          publicUrl: `${config.publicUrl}/stream/${encodeURIComponent(public_id)}/${encodeURIComponent(data.name)}?download=${encodeURIComponent(downloadStem(parent.rows[0].title, data.resolution))}`,
        }
      : {}),
  }));
}
export async function createRendition(
  tenant: string,
  assetId: string,
  body: StaticRequest,
  options: { compatibleOnly?: boolean; idempotent?: boolean } = {},
) {
  return transaction(async (db) => {
    const parent = await db.query(parentSql(options.compatibleOnly), [
      assetId,
      tenant,
    ]);
    if (
      !parent.rowCount ||
      !["processing", "ready"].includes(parent.rows[0].status)
    )
      throw apiError(404, "not_found", "Video unavailable.");
    if (
      (
        await db.query(
          "SELECT 1 FROM legacy_mp4_exports WHERE asset_id=$1 AND mode<>'none'",
          [assetId],
        )
      ).rowCount
    )
      throw apiError(
        400,
        "invalid_parameters",
        "Disable mp4_support before requesting modern renditions.",
      );
    const current = await db.query<StaticRequest & { id: string }>(
      "SELECT id,resolution FROM static_renditions WHERE asset_id=$1 AND status NOT IN ('deleting','deleted')",
      [assetId],
    );
    const previous = current.rows.find((r) => r.resolution === body.resolution);
    if (options.idempotent && previous)
      return (
        await db.query("SELECT compatible_static_data($1) AS data", [
          previous.id,
        ])
      ).rows[0].data;
    const error = validateStaticRequests([...current.rows, body]);
    if (error) throw apiError(400, "invalid_parameters", error);
    const [id] = await insertRenditions(db, assetId, [body]);
    return (await db.query("SELECT compatible_static_data($1) AS data", [id]))
      .rows[0].data;
  });
}
export async function deleteRendition(
  tenant: string,
  assetId: string,
  id: string,
  options: { compatibleOnly?: boolean } = {},
) {
  await transaction(async (db) => {
    if (
      !(await db.query(parentSql(options.compatibleOnly), [assetId, tenant]))
        .rowCount
    )
      throw apiError(404, "not_found", "Video not found.");
    const row = await db.query(
      "SELECT status FROM static_renditions WHERE id=$1 AND asset_id=$2 FOR UPDATE",
      [id, assetId],
    );
    if (!row.rowCount) throw apiError(404, "not_found", "File not found.");
    if (["deleted", "deleting"].includes(row.rows[0].status)) {
      if (options.compatibleOnly)
        throw apiError(404, "not_found", "Static rendition not found.");
      return;
    }
    const result = await db.query(
      "UPDATE static_renditions SET status='deleting',generation=generation+1 WHERE id=$1 RETURNING generation",
      [id],
    );
    await renditionEvent(db, id, "video.asset.static_rendition.deleted");
    await db.query(
      "INSERT INTO rendition_outbox(rendition_id,kind,generation) VALUES($1,'static-cleanup',$2)",
      [id, result.rows[0].generation],
    );
  });
}
export async function retryRendition(
  tenant: string,
  assetId: string,
  id: string,
) {
  return transaction(async (db) => {
    const parent = await db.query(parentSql(), [assetId, tenant]);
    if (
      !parent.rowCount ||
      !["processing", "ready"].includes(parent.rows[0].status)
    )
      throw apiError(404, "not_found", "Video unavailable.");
    const row = await db.query(
      "SELECT status FROM static_renditions WHERE id=$1 AND asset_id=$2 FOR UPDATE",
      [id, assetId],
    );
    if (!row.rowCount) throw apiError(404, "not_found", "File not found.");
    if (row.rows[0].status === "preparing")
      return (await db.query("SELECT compatible_static_data($1) AS data", [id]))
        .rows[0].data;
    if (row.rows[0].status !== "errored")
      throw apiError(409, "not_retryable", "Only failed files can be retried.");
    const result = await db.query(
      "UPDATE static_renditions SET status='preparing',generation=generation+1,error_code=NULL,output_prefix=NULL,processing_token=NULL,processing_started_at=NULL WHERE id=$1 RETURNING generation",
      [id],
    );
    await db.query(
      "INSERT INTO rendition_outbox(rendition_id,kind,generation) VALUES($1,'static-render',$2)",
      [id, result.rows[0].generation],
    );
    await renditionEvent(db, id, "video.asset.static_rendition.created");
    return (await db.query("SELECT compatible_static_data($1) AS data", [id]))
      .rows[0].data;
  });
}
export type DownloadAsset = Asset & {
  rendition_id: string;
  rendition_generation: number;
  rendition_prefix: string;
  rendition_name: string;
  resolution: string;
};
export async function readyRendition(
  tenant: string,
  assetId: string,
  id: string,
) {
  const result = await pool.query<DownloadAsset>(
    `SELECT a.*,r.id AS rendition_id,r.generation AS rendition_generation,r.output_prefix AS rendition_prefix,r.name AS rendition_name,r.resolution
 FROM assets a JOIN static_renditions r ON r.asset_id=a.id WHERE a.id=$1 AND a.tenant_id=$2 AND r.id=$3 AND a.status='ready' AND r.status='ready'`,
    [assetId, tenant, id],
  );
  if (!result.rowCount) throw apiError(404, "not_found", "File unavailable.");
  return result.rows[0];
}
