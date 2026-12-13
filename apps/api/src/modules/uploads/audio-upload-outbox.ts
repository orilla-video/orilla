import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { s3Observation } from "../../../../../packages/core/infrastructure/storage.js";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import type { Upload } from "../../../../../packages/core/types.js";
import {
  cancelTrackUpload,
  completeTrackUpload,
} from "../tracks/track-upload-service.js";
export async function reconcileTrackUploads() {
  const sessions = (
    await pool.query<
      Upload & {
        parent_status: string;
        track_status: string;
        current_generation: number;
      }
    >(`SELECT u.*,a.status AS parent_status,t.status AS track_status,t.generation AS current_generation
    FROM uploads u JOIN assets a ON a.id=u.asset_id JOIN text_tracks t ON t.id=u.track_id
    WHERE u.track_id IS NOT NULL AND (u.status IN ('creating','uploading') OR (a.status IN ('deleting','deleted') AND u.status IN ('cancelled','completed') AND t.status NOT IN ('deleting','deleted'))) ORDER BY u.checked_at,u.id LIMIT 50`)
  ).rows;
  // Independent from primary observations so a stalled video cannot starve tracks.
  const observationSignal = AbortSignal.timeout(2500);
  for (const u of sessions) {
    const expired = new Date(u.expires_at).getTime() <= Date.now();
    const observable =
      u.parent_status === "ready" &&
      !expired &&
      u.track_status === "preparing" &&
      u.current_generation === u.track_generation;
    if (observable && observationSignal.aborted) continue;
    if (!observable)
      await pool.query("UPDATE uploads SET checked_at=now() WHERE id=$1", [
        u.id,
      ]);
    if (u.parent_status !== "ready") {
      await cancelTrackUpload(u);
      continue;
    }
    if (
      expired ||
      u.track_status !== "preparing" ||
      u.current_generation !== u.track_generation
    ) {
      await cancelTrackUpload(u, expired);
      continue;
    }
    try {
      observationSignal.throwIfAborted();
      const object = await s3Observation.send(
        new HeadObjectCommand({ Bucket: config.bucket, Key: u.object_key }),
        { abortSignal: observationSignal },
      );
      observationSignal.throwIfAborted();
      if (
        object.ContentLength === Number(u.size_bytes) &&
        object.Metadata?.upload === u.id
      )
        await completeTrackUpload(u);
    } catch {
      /* Completion callback can be retried after the object or metadata becomes visible. */
    } finally {
      await pool.query("UPDATE uploads SET checked_at=now() WHERE id=$1", [
        u.id,
      ]);
    }
  }
}
