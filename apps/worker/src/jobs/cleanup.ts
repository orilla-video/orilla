import { abortStoredUploadsMultipart } from "../../../../packages/core/assets/track-uploads.js";
import type { JobWithMetadata } from "pg-boss";
import {
  pool,
  transaction,
} from "../../../../packages/core/infrastructure/db.js";
import { deletePrefix } from "../../../../packages/core/infrastructure/storage.js";
import type { Asset, Upload } from "../../../../packages/core/types.js";
import { encodingLeaseMinutes, type AssetJob } from "./asset-job.js";

export async function processCleanup(job: JobWithMetadata<AssetJob>) {
  const { assetId, generation } = job.data;
  const asset = await pool.query<
    Asset & { processing_token: string | null; lease_active: boolean }
  >(
    `SELECT *,
    processing_started_at > now()-interval '${encodingLeaseMinutes} minutes' AS lease_active FROM assets WHERE id=$1`,
    [assetId],
  );
  const row = asset.rows[0];
  if (!row || row.status !== "deleting" || row.generation !== generation)
    return;
  // A clip accepted under the ready source lock owns this snapshot until materialized.
  // New children cannot be created once the source is deleting. Terminal/cancelled children release it.
  const clips = await pool.query(
    "SELECT id FROM assets WHERE source_asset_id=$1 AND source_ingested_at IS NULL AND status='processing' LIMIT 1",
    [assetId],
  );
  if (clips.rowCount)
    throw new Error("Clip source materialization is still completing");
  const audioClips = await pool.query(
    "SELECT 1 FROM text_tracks t JOIN text_tracks source ON source.id=t.source_track_id JOIN assets a ON a.id=t.asset_id WHERE source.asset_id=$1 AND t.status='preparing' AND a.status IN ('processing','ready') LIMIT 1",
    [assetId],
  );
  if (audioClips.rowCount)
    throw new Error("Audio clip source materialization is still completing");
  // The encoding heartbeat observes deletion and stops the subprocess; wait until its upload and cleanup finish.
  if (row.processing_token && row.lease_active)
    throw new Error("Encoding cancellation is still completing");
  const imageLeases = await pool.query(
    "SELECT id FROM image_cache WHERE asset_id=$1 AND processing_token IS NOT NULL AND processing_started_at>now()-interval '5 minutes'",
    [assetId],
  );
  if (imageLeases.rowCount)
    throw new Error("Image cancellation is still completing");
  const trackLeases = await pool.query(
    "SELECT id FROM text_tracks WHERE asset_id=$1 AND processing_token IS NOT NULL AND processing_started_at>now()-interval '5 minutes'",
    [assetId],
  );
  if (trackLeases.rowCount)
    throw new Error("Text track cancellation is still completing");
  if (
    (
      await pool.query(
        "SELECT 1 FROM audio_presentations WHERE asset_id=$1 AND processing_token IS NOT NULL AND processing_started_at>now()-interval '5 minutes'",
        [assetId],
      )
    ).rowCount
  )
    throw new Error("Audio presentation cancellation is still completing");
  const masterLeases = await pool.query(
    "SELECT id FROM master_exports WHERE asset_id=$1 AND processing_token IS NOT NULL AND processing_started_at>now()-interval '5 minutes'",
    [assetId],
  );
  if (masterLeases.rowCount)
    throw new Error("Master cancellation is still completing");
  const staticLeases = await pool.query(
    "SELECT id FROM static_renditions WHERE asset_id=$1 AND processing_token IS NOT NULL AND processing_started_at>now()-interval '5 minutes'",
    [assetId],
  );
  if (staticLeases.rowCount)
    throw new Error("Static rendition cancellation is still completing");
  if (
    (
      await pool.query(
        "SELECT 1 FROM legacy_mp4_exports WHERE asset_id=$1 AND processing_token IS NOT NULL AND processing_started_at>now()-interval '5 minutes'",
        [assetId],
      )
    ).rowCount
  )
    throw new Error("Legacy MP4 cancellation is still completing");
  const uploads = await pool.query<Upload>(
    "SELECT * FROM uploads WHERE asset_id=$1 ORDER BY checked_at,id",
    [assetId],
  );
  const cleanupSignal = AbortSignal.timeout(30000);
  await abortStoredUploadsMultipart(uploads.rows, cleanupSignal);
  await deletePrefix(`assets/${assetId}/`, cleanupSignal);
  await transaction(async (db) => {
    const result = await db.query(
      `UPDATE assets SET status='deleted',source_url=NULL,input_info=NULL,output_prefix=NULL,output_files='[]',variants='[]',
      processing_token=NULL,processing_started_at=NULL WHERE id=$1 AND generation=$2 AND status='deleting'`,
      [assetId, generation],
    );
    if (result.rowCount) {
      await db.query(
        "UPDATE audio_presentations SET status='deleted',output_prefix=NULL,output_files='[]',processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1",
        [assetId],
      );
      await db.query(
        "UPDATE legacy_mp4_exports SET mode='none',status='disabled',generation=generation+1,files='[]',output_prefix=NULL,processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1",
        [assetId],
      );
      await db.query(
        "UPDATE image_cache SET status='errored',error_code='ASSET_DELETED',output_prefix=NULL,processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1",
        [assetId],
      );
      await db.query(
        "UPDATE text_tracks SET status='deleted',source_url=NULL,source_key=NULL,source_track_id=NULL,output_files='[]',output_prefix=NULL,processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1",
        [assetId],
      );
      await db.query(
        "UPDATE master_exports SET status='deleted',url=NULL,output_prefix=NULL,processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1",
        [assetId],
      );
      await db.query(
        "UPDATE static_renditions SET status='deleted',output_prefix=NULL,processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1",
        [assetId],
      );
      await db.query(
        `UPDATE uploads SET status='cancelled',
         cleanup_s3_id=COALESCE(cleanup_s3_id,s3_id),
         s3_id=NULL WHERE asset_id=$1`,
        [assetId],
      );
      await db.query(
        "INSERT INTO asset_events(asset_id,generation,type) VALUES($1,$2,'deleted')",
        [assetId, generation],
      );
    }
  });
}
