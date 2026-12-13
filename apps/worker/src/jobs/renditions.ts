import { randomUUID } from "node:crypto";
import { isDerivedStorageLimit } from "../../../../packages/core/infrastructure/storage-write-intents.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWithMetadata } from "pg-boss";
import {
  pool,
  transaction,
} from "../../../../packages/core/infrastructure/db.js";
import {
  deletePrefix,
  downloadObject,
  uploadFile,
} from "../../../../packages/core/infrastructure/storage.js";
import { renditionEvent } from "../../../../packages/core/assets/renditions.js";
import {
  encodeStatic,
  SkippedRendition,
} from "../../../../packages/media/processing/static.js";
import { InvalidMediaError } from "../../../../packages/media/processing/encode.js";

export type RenditionJob = { renditionId: string; generation: number };
export const renditionControllers = new Set<AbortController>();
export async function processRendition(
  job: JobWithMetadata<RenditionJob>,
  encode = encodeStatic,
) {
  const { renditionId: id, generation } = job.data,
    token = randomUUID();
  // All multi-row transactions lock parent before child, including publish/delete/reconcile.
  const claimed = await transaction(async (db) => {
    const parent = await db.query(
      "SELECT a.* FROM assets a JOIN static_renditions r ON r.asset_id=a.id WHERE r.id=$1 AND a.status='ready' FOR UPDATE OF a",
      [id],
    );
    if (!parent.rowCount) return;
    const result = await db.query(
      `UPDATE static_renditions SET processing_token=$3,processing_started_at=now()
      WHERE id=$1 AND generation=$2 AND status='preparing'
      AND (processing_token IS NULL OR processing_started_at<now()-interval '5 minutes') RETURNING *`,
      [id, generation, token],
    );
    if (!result.rowCount) {
      const row = (
        await db.query(
          "SELECT status,generation FROM static_renditions WHERE id=$1",
          [id],
        )
      ).rows[0];
      if (row?.status === "preparing" && row.generation === generation)
        throw new Error("Static rendition lease active");
      return;
    }
    const prefix = `assets/${parent.rows[0].id}/static/${id}/${generation}/${token}`;
    await db.query(
      "INSERT INTO static_attempts(token,rendition_id,output_prefix,generation) VALUES($1,$2,$3,$4)",
      [token, id, prefix, generation],
    );
    return { asset: parent.rows[0], rendition: result.rows[0], prefix };
  });
  if (!claimed) return;
  const { asset, rendition } = claimed;
  const controller = new AbortController();
  renditionControllers.add(controller);
  const cancel = () => controller.abort();
  job.signal?.addEventListener("abort", cancel, { once: true });
  if (job.signal?.aborted) cancel();
  const prefix = claimed.prefix;
  let directory: string | undefined,
    published = false,
    writesConfirmed = true,
    heartbeatBusy = false;
  const heartbeat = setInterval(async () => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    try {
      const result = await pool.query(
        `UPDATE static_renditions r SET processing_started_at=now()
        WHERE r.id=$1 AND r.generation=$2 AND r.processing_token=$3 AND r.status='preparing'
        AND EXISTS(SELECT 1 FROM assets a WHERE a.id=r.asset_id AND a.status='ready' AND a.generation=$4)`,
        [id, generation, token, asset.generation],
      );
      if (!result.rowCount) cancel();
    } catch {
      cancel();
    } finally {
      heartbeatBusy = false;
    }
  }, 2000);
  try {
    directory = await mkdtemp(join(tmpdir(), "static-rendition-"));
    const source = join(directory, "source"),
      path = join(directory, rendition.name);
    await downloadObject(asset.source_key, source, controller.signal);
    const metadata = await encode(
      source,
      path,
      rendition.resolution,
      asset.variants,
      controller.signal,
      asset.compat_settings.normalize_audio,
    );
    writesConfirmed = false;
    writesConfirmed = await uploadFile(
      `${prefix}/${rendition.name}`,
      path,
      controller.signal,
    );
    controller.signal.throwIfAborted();
    published = await transaction(async (db) => {
      const parent = await db.query(
        "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
        [asset.id, asset.generation],
      );
      if (!parent.rowCount) return false;
      const result = await db.query(
        `UPDATE static_renditions SET status='ready',output_prefix=$4,width=$5,height=$6,filesize=$7,bitrate=$8,resolution_tier=$9,error_code=NULL
        WHERE id=$1 AND generation=$2 AND processing_token=$3 AND status='preparing'`,
        [
          id,
          generation,
          token,
          prefix,
          metadata.width,
          metadata.height,
          metadata.filesize,
          metadata.bitrate,
          metadata.resolutionTier,
        ],
      );
      if (!result.rowCount) return false;
      await renditionEvent(db, id, "video.asset.static_rendition.ready");
      return true;
    });
  } catch (error) {
    const derivedQuota = isDerivedStorageLimit(error);
    if (derivedQuota) writesConfirmed = true;
    const terminal =
      derivedQuota ||
      error instanceof SkippedRendition ||
      error instanceof InvalidMediaError ||
      job.retryCount >= job.retryLimit;
    if (terminal)
      await transaction(async (db) => {
        const parent = await db.query(
          "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
          [asset.id, asset.generation],
        );
        if (!parent.rowCount) return;
        const status =
          error instanceof SkippedRendition ? "skipped" : "errored";
        const result = await db.query(
          "UPDATE static_renditions SET status=$4,error_code=$5 WHERE id=$1 AND generation=$2 AND processing_token=$3 AND status='preparing'",
          [
            id,
            generation,
            token,
            status,
            derivedQuota
              ? "ENVIRONMENT_DERIVED_LIMIT"
              : error instanceof SkippedRendition
                ? error.message
                : "STATIC_PROCESSING_FAILED",
          ],
        );
        if (result.rowCount)
          await renditionEvent(
            db,
            id,
            `video.asset.static_rendition.${status}`,
          );
      });
    else {
      const live = await pool.query(
        "SELECT r.id FROM static_renditions r JOIN assets a ON a.id=r.asset_id WHERE r.id=$1 AND r.generation=$2 AND r.processing_token=$3 AND r.status='preparing' AND a.status='ready' AND a.generation=$4",
        [id, generation, token, asset.generation],
      );
      if (live.rowCount) throw error;
    }
  } finally {
    clearInterval(heartbeat);
    job.signal?.removeEventListener("abort", cancel);
    renditionControllers.delete(controller);
    try {
      await pool.query(
        `UPDATE static_attempts SET next_cleanup_at=now()+interval '5 minutes',
         writer_finished_at=CASE WHEN $2 THEN COALESCE(writer_finished_at,clock_timestamp()) ELSE writer_finished_at END WHERE token=$1`,
        [token, writesConfirmed],
      );
      if (!published) {
        const authoritative = await pool.query(
          "SELECT output_prefix FROM static_renditions WHERE id=$1 FOR UPDATE",
          [id],
        );
        published = authoritative.rows[0]?.output_prefix === prefix;
      }
      if (!published) await deletePrefix(prefix + "/");
      // An uncertain remote PUT may finish after cleanup; keep its durable intent.
    } finally {
      await pool.query(
        "UPDATE static_renditions SET processing_token=NULL,processing_started_at=NULL WHERE id=$1 AND processing_token=$2",
        [id, token],
      );
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
}
export async function processRenditionCleanup(
  job: JobWithMetadata<RenditionJob>,
) {
  const { renditionId: id, generation } = job.data;
  const row = (
    await pool.query(
      "SELECT *,processing_started_at>now()-interval '5 minutes' AS lease_active FROM static_renditions WHERE id=$1",
      [id],
    )
  ).rows[0];
  if (!row || row.status !== "deleting" || row.generation !== generation)
    return;
  if (row.processing_token && row.lease_active)
    throw new Error("Static rendition cancellation is still completing");
  await deletePrefix(`assets/${row.asset_id}/static/${id}/`);
  await pool.query(
    "UPDATE static_renditions SET status='deleted',output_prefix=NULL,processing_token=NULL,processing_started_at=NULL WHERE id=$1 AND generation=$2 AND status='deleting'",
    [id, generation],
  );
}
