import { reconcileTrackUploads } from "./audio-upload-outbox.js";
import { reconcileNativeUploadCleanup } from "./native-upload-cleanup.js";
import {
  dispatchLegacyMP4,
  reconcileLegacyMP4,
} from "../renditions/legacy-mp4-outbox.js";
import { backfillNativeAssets } from "../../../../../packages/core/assets/native-assets.js";
import { completeNativeUpload } from "./native-upload-service.js";
import type { Upload } from "../../../../../packages/core/types.js";
import {
  dispatchMasters,
  reconcileMasters,
} from "../renditions/master-outbox.js";
import { dispatchImages, reconcileImages } from "../playback/image-outbox.js";
import {
  dispatchTrackOutbox,
  reconcileTracks,
} from "../tracks/track-outbox.js";
import {
  transaction,
  pool,
} from "../../../../../packages/core/infrastructure/db.js";
import {
  boss,
  queueDatabase,
} from "../../../../../packages/core/infrastructure/queue.js";
import {
  s3Observation,
  deletePrefix,
} from "../../../../../packages/core/infrastructure/storage.js";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { renditionEvent } from "../../../../../packages/core/assets/renditions.js";
export async function dispatchOutbox() {
  await dispatchLegacyMP4();
  await dispatchMasters();
  await dispatchImages();
  await dispatchTrackOutbox();
  await transaction(async (db) => {
    const pending = await db.query(
      "SELECT * FROM job_outbox WHERE sent_at IS NULL ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED",
    );
    for (const row of pending.rows) {
      // Broker insertion and receipt share this transaction; workers retain generation/token fences.
      const jobId = await boss.send(
        row.kind,
        { assetId: row.asset_id, generation: row.generation },
        {
          singletonKey: `${row.asset_id}:${row.generation}`,
          db: queueDatabase(db),
        },
      );
      await db.query(
        "UPDATE job_outbox SET sent_at=now(),queue_job_id=$2,cleanup_checked_at=NULL WHERE id=$1",
        [row.id, jobId],
      );
    }
  });
  await transaction(async (db) => {
    const pending =
      await db.query(`SELECT o.* FROM rendition_outbox o JOIN static_renditions r ON r.id=o.rendition_id
      JOIN assets a ON a.id=r.asset_id WHERE o.sent_at IS NULL
      AND (o.kind='static-cleanup' OR (a.status='ready' AND r.status='preparing' AND r.generation=o.generation))
      ORDER BY o.id LIMIT 20 FOR UPDATE OF o SKIP LOCKED`);
    for (const row of pending.rows) {
      const jobId = await boss.send(
        row.kind,
        { renditionId: row.rendition_id, generation: row.generation },
        {
          singletonKey: `${row.rendition_id}:${row.generation}`,
          db: queueDatabase(db),
        },
      );
      await db.query(
        "UPDATE rendition_outbox SET sent_at=now(),queue_job_id=$2,cleanup_checked_at=NULL WHERE id=$1",
        [row.id, jobId],
      );
    }
  });
}
export async function reconcileRenditions() {
  // Also rescue a failed final queue attempt whose error transaction rolled back but
  // finally released its lease. Re-sends are safe even if a delayed job still exists.
  const recoverable = `(r.processing_started_at<now()-interval '5 minutes' OR
    (r.processing_token IS NULL AND EXISTS(SELECT 1 FROM rendition_outbox o WHERE o.rendition_id=r.id
      AND o.kind='static-render' AND o.generation=r.generation AND o.sent_at<now()-interval '5 minutes')))`;
  await transaction(async (db) => {
    // Parent-first locking is shared with API deletion and worker publication.
    const parents =
      await db.query(`SELECT a.id,a.status FROM assets a WHERE EXISTS(
      SELECT 1 FROM static_renditions r WHERE r.asset_id=a.id AND r.status='preparing'
      AND (a.status='errored' OR ${recoverable}))
      ORDER BY a.id LIMIT 50 FOR UPDATE OF a SKIP LOCKED`);
    for (const parent of parents.rows) {
      if (parent.status === "errored") {
        const rows = await db.query(
          "UPDATE static_renditions SET status='errored',error_code='ASSET_INGEST_ERROR' WHERE asset_id=$1 AND status='preparing' RETURNING id",
          [parent.id],
        );
        for (const row of rows.rows)
          await renditionEvent(
            db,
            row.id,
            "video.asset.static_rendition.errored",
          );
      } else {
        const rows = await db.query(
          `UPDATE static_renditions r SET processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1 AND status='preparing' AND ${recoverable} RETURNING id,generation`,
          [parent.id],
        );
        for (const row of rows.rows)
          await db.query(
            "INSERT INTO rendition_outbox(rendition_id,kind,generation) VALUES($1,'static-render',$2) ON CONFLICT(rendition_id,kind,generation) DO UPDATE SET sent_at=NULL",
            [row.id, row.generation],
          );
      }
    }
  });
  await transaction(async (db) => {
    const attempts =
      await db.query(`SELECT t.* FROM static_attempts t JOIN static_renditions r ON r.id=t.rendition_id
      WHERE t.next_cleanup_at<=now() AND (t.writer_finished_at IS NULL OR t.cleaned_at IS NULL) AND t.token IS DISTINCT FROM r.processing_token
      AND t.output_prefix IS DISTINCT FROM r.output_prefix ORDER BY t.next_cleanup_at LIMIT 10 FOR UPDATE OF t SKIP LOCKED`);
    for (const attempt of attempts.rows) {
      let cleaned = false;
      try {
        await deletePrefix(attempt.output_prefix + "/");
        cleaned = true;
      } catch {
        /* Keep durable cleanup work. */
      }
      // Retain abandoned-attempt tombstones and periodically sweep again: an old
      // process may resume an in-flight upload after losing its lease. Confirmed
      // writers require a later successful sweep before retention can retire them.
      await db.query(
        `UPDATE static_attempts SET next_cleanup_at=now()+$2::integer*interval '1 minute',
         cleaned_at=CASE WHEN $3 THEN COALESCE(cleaned_at,clock_timestamp()) ELSE cleaned_at END WHERE token=$1`,
        [
          attempt.token,
          cleaned ? 10 : 1,
          cleaned && Boolean(attempt.writer_finished_at),
        ],
      );
    }
  });
}
export async function reconcileUploads() {
  await backfillNativeAssets();
  await reconcileLegacyMP4();
  await reconcileMasters();
  await reconcileImages();
  await reconcileTracks();
  await reconcileRenditions();
  // Rescue expired leases and exhausted jobs whose terminal event transaction rolled back.
  // A cleared lease with an old sent outbox must not pin dependent source deletion forever.
  await transaction(async (db) => {
    const abandoned = await db.query(
      `UPDATE assets a SET processing_token=NULL,processing_started_at=NULL WHERE status='processing'
       AND ((processing_token IS NOT NULL AND processing_started_at<now()-interval '5 minutes')
        OR (processing_token IS NULL AND EXISTS(SELECT 1 FROM job_outbox o WHERE o.asset_id=a.id AND o.generation=a.generation AND o.kind='encode' AND o.sent_at<now()-interval '5 minutes')))
       RETURNING id,generation`,
    );
    for (const a of abandoned.rows)
      await db.query(
        "INSERT INTO job_outbox(kind,asset_id,generation) VALUES('encode',$1,$2) ON CONFLICT(kind,asset_id,generation) DO UPDATE SET sent_at=NULL",
        [a.id, a.generation],
      );
  });
  const uploads = await pool.query(
    "SELECT u.* FROM uploads u JOIN assets a ON a.id=u.asset_id WHERE u.status IN ('uploading','creating') AND a.status='uploading' ORDER BY u.checked_at,u.id LIMIT 50",
  );
  const observationSignal = AbortSignal.timeout(2500);
  for (const u of uploads.rows) {
    const expired = new Date(u.expires_at).getTime() <= Date.now();
    // Preserve unvisited sessions' place in the next batch. Expiry is durable
    // database work and must still progress when storage observations time out.
    if (!expired && observationSignal.aborted) continue;
    if (expired) {
      await pool.query("UPDATE uploads SET checked_at=now() WHERE id=$1", [
        u.id,
      ]);
      // Keep the known ID and commit cleanup intent before any remote effect.
      // The existing cleanup worker and terminal sweep own multipart reclamation.
      await transaction(async (db) => {
        const a = await db.query(
          "UPDATE assets SET status='deleting',generation=generation+1 WHERE id=$1 AND status='uploading' RETURNING generation",
          [u.asset_id],
        );
        if (a.rowCount) {
          await db.query("UPDATE uploads SET status='expired' WHERE id=$1", [
            u.id,
          ]);
          await db.query(
            "INSERT INTO job_outbox(kind,asset_id,generation) VALUES('cleanup',$1,$2) ON CONFLICT DO NOTHING",
            [u.asset_id, a.rows[0].generation],
          );
        }
      });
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
        object.ContentLength !== Number(u.size_bytes) ||
        object.Metadata?.upload !== u.id
      )
        continue;
      await completeNativeUpload(u as Upload);
    } catch {
      /* incomplete objects aren't visible until S3 completion */
    } finally {
      await pool.query("UPDATE uploads SET checked_at=now() WHERE id=$1", [
        u.id,
      ]);
    }
  }
  await reconcileTrackUploads();
  await reconcileNativeUploadCleanup();
}
