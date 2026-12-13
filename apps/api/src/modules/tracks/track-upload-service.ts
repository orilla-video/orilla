import type { PoolClient } from "pg";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import type { Upload } from "../../../../../packages/core/types.js";
import { recordAuxiliaryIngest } from "../../../../../packages/core/usage/usage-auxiliary.js";
import { trackEvent } from "../../../../../packages/core/assets/tracks.js";
import { apiError } from "../../shared/auth.js";
/** Shared lifecycle for independently uploaded audio and text tracks. */
export async function uploadAcceptsBytes(
  u: Upload,
  db: Pick<PoolClient, "query"> = pool,
) {
  return Boolean(
    (
      await db.query(
        `SELECT 1 FROM assets a LEFT JOIN text_tracks t ON t.id=$3 AND t.asset_id=a.id
    WHERE a.id=$1 AND a.tenant_id=$2 AND (($3::uuid IS NULL AND a.status='uploading') OR
    ($3::uuid IS NOT NULL AND a.status='ready' AND t.status='preparing' AND t.generation=$4 AND t.source_key=$5))`,
        [
          u.asset_id,
          u.tenant_id,
          u.track_id ?? null,
          u.track_generation ?? null,
          u.object_key,
        ],
      )
    ).rowCount,
  );
}
export async function completeTrackUpload(u: Upload) {
  return transaction(async (db) => {
    const parent = (
      await db.query(
        "SELECT status FROM assets WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
        [u.asset_id, u.tenant_id],
      )
    ).rows[0];
    const track = (
      await db.query(
        "SELECT status,generation,source_key FROM text_tracks WHERE id=$1 AND asset_id=$2 FOR UPDATE",
        [u.track_id, u.asset_id],
      )
    ).rows[0];
    const current = (
      await db.query("SELECT * FROM uploads WHERE id=$1 FOR UPDATE", [u.id])
    ).rows[0];
    if (
      !parent ||
      parent.status !== "ready" ||
      !track ||
      track.generation !== u.track_generation ||
      ["deleting", "deleted"].includes(track.status)
    )
      throw apiError(
        409,
        "UPLOAD_CLOSED",
        "The track no longer accepts this upload.",
      );
    if (current?.status === "completed") return false;
    if (
      !current ||
      !["creating", "uploading"].includes(current.status) ||
      new Date(current.expires_at).getTime() <= Date.now() ||
      track.status !== "preparing" ||
      track.source_key !== u.object_key
    )
      throw apiError(409, "UPLOAD_CLOSED", "The upload session is closed.");
    await db.query(
      "UPDATE text_tracks SET source_ingested_at=clock_timestamp(),source_size=$2,source_kind='upload',is_internal_source=false WHERE id=$1",
      [u.track_id, current.size_bytes],
    );
    await recordAuxiliaryIngest(db, u.track_id!, u.track_generation!);
    await db.query("UPDATE uploads SET status='completed' WHERE id=$1", [u.id]);
    await db.query(
      "INSERT INTO track_outbox(track_id,kind,generation) VALUES($1,'track-ingest',$2) ON CONFLICT DO NOTHING",
      [u.track_id, u.track_generation],
    );
    return true;
  });
}
export async function cancelTrackUpload(u: Upload, expired = false) {
  await transaction(async (db) => {
    await db.query("SELECT id FROM assets WHERE id=$1 FOR UPDATE", [
      u.asset_id,
    ]);
    const track = (
      await db.query(
        "SELECT generation,status FROM text_tracks WHERE id=$1 AND asset_id=$2 FOR UPDATE",
        [u.track_id, u.asset_id],
      )
    ).rows[0];
    const current = (
      await db.query("SELECT status FROM uploads WHERE id=$1 FOR UPDATE", [
        u.id,
      ])
    ).rows[0];
    if (!track || !current) return;
    if (expired && current.status === "completed") return;
    await db.query("UPDATE uploads SET status=$2 WHERE id=$1", [
      u.id,
      expired ? "expired" : "cancelled",
    ]);
    if (!["deleting", "deleted"].includes(track.status)) {
      const next = track.generation + 1;
      await db.query(
        "UPDATE text_tracks SET status='deleting',generation=$2,source_url=NULL WHERE id=$1",
        [u.track_id, next],
      );
      await trackEvent(db, u.track_id!, "video.asset.track.deleted");
      await db.query(
        "INSERT INTO track_outbox(track_id,kind,generation) VALUES($1,'track-cleanup',$2) ON CONFLICT DO NOTHING",
        [u.track_id, next],
      );
    }
  });
}

/** Scope was checked by the caller before serializing any pending session. */
export async function withPendingTrackUploads<T extends { id: string }>(
  assetId: string,
  tracks: T[],
) {
  const sessions = (
    await pool.query(
      "SELECT track_id,id,status,filename,fingerprint,size_bytes,expires_at FROM uploads WHERE asset_id=$1 AND track_id IS NOT NULL AND status IN ('creating','uploading')",
      [assetId],
    )
  ).rows;
  return tracks.map((t) => {
    const u = sessions.find((u) => u.track_id === t.id);
    return {
      ...t,
      ...(u
        ? {
            upload: {
              id: u.id,
              status: u.status,
              filename: u.filename,
              fingerprint: u.fingerprint,
              sizeBytes: Number(u.size_bytes),
              expiresAt: u.expires_at,
            },
          }
        : {}),
    };
  });
}
