import { recordPrimaryIngest } from "../../../../../packages/core/usage/usage-ingest.js";
import { completeTrackUpload } from "../tracks/track-upload-service.js";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { adoptNativeAsset } from "../../../../../packages/core/assets/native-assets.js";
import { recordInitialInputs } from "../../../../../packages/core/assets/inputs.js";
import type { Upload } from "../../../../../packages/core/types.js";
import { apiError } from "../../shared/auth.js";
/** Caller verified S3 object length and upload metadata. Parent lock precedes session lock everywhere. */
export async function completeNativeUpload(upload: Upload): Promise<boolean> {
  if (upload.track_id) return completeTrackUpload(upload);
  return transaction(async (db) => {
    const asset = (
      await db.query(
        "SELECT id,status,generation FROM assets WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
        [upload.asset_id, upload.tenant_id],
      )
    ).rows[0];
    const current = (
      await db.query(
        "SELECT status,expires_at FROM uploads WHERE id=$1 AND asset_id=$2 AND tenant_id=$3 FOR UPDATE",
        [upload.id, upload.asset_id, upload.tenant_id],
      )
    ).rows[0];
    if (!asset || !current)
      throw apiError(409, "UPLOAD_CLOSED", "The session is closed.");
    if (current.status === "completed") return false;
    if (
      !["uploading", "creating"].includes(current.status) ||
      new Date(current.expires_at).getTime() <= Date.now()
    )
      throw apiError(409, "UPLOAD_CLOSED", "The session is closed.");
    if (asset.status !== "uploading")
      throw apiError(
        409,
        "ASSET_CLOSED",
        "The video no longer accepts processing.",
      );
    await db.query(
      "UPDATE assets SET status='processing',source_ingested_at=clock_timestamp() WHERE id=$1",
      [asset.id],
    );
    await recordPrimaryIngest(db, asset.id, asset.generation, "upload");
    await adoptNativeAsset(db, asset.id);
    await recordInitialInputs(db, asset.id, {});
    await db.query("UPDATE uploads SET status='completed' WHERE id=$1", [
      upload.id,
    ]);
    await db.query(
      "SELECT queue_compatible_event($1,'video.asset.created','asset',$2::text,compatible_asset_data($2::text::uuid))",
      [upload.tenant_id, asset.id],
    );
    await db.query(
      "INSERT INTO asset_events(asset_id,generation,type) VALUES($1,$2,'processing')",
      [asset.id, asset.generation],
    );
    await db.query(
      "INSERT INTO job_outbox(kind,asset_id,generation) VALUES('encode',$1,$2) ON CONFLICT DO NOTHING",
      [asset.id, asset.generation],
    );
    return true;
  });
}
