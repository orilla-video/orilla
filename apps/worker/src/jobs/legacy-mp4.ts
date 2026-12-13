import { randomUUID } from "node:crypto";
import { isDerivedStorageLimit } from "../../../../packages/core/infrastructure/storage-write-intents.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { JobWithMetadata } from "pg-boss";
import {
  pool,
  transaction,
} from "../../../../packages/core/infrastructure/db.js";
import {
  downloadObject,
  uploadFile,
  deletePrefix,
} from "../../../../packages/core/infrastructure/storage.js";
import { legacyMP4Event } from "../../../../packages/core/assets/legacy-mp4.js";
import { encodeLegacyMP4 } from "../../../../packages/media/processing/legacy-mp4.js";
import { InvalidMediaError } from "../../../../packages/media/processing/encode.js";
export type LegacyMP4Job = { assetId: string; generation: number };
export const legacyMP4Controllers = new Set<AbortController>();
export async function processLegacyMP4(
  job: JobWithMetadata<LegacyMP4Job>,
  encode = encodeLegacyMP4,
) {
  const { assetId, generation } = job.data,
    token = randomUUID();
  const claimed = await transaction(async (db) => {
    const asset = (
      await db.query(
        "SELECT * FROM assets WHERE id=$1 AND status='ready' FOR UPDATE",
        [assetId],
      )
    ).rows[0];
    if (!asset) return;
    const current = (
      await db.query(
        "SELECT * FROM legacy_mp4_exports WHERE asset_id=$1 FOR UPDATE",
        [assetId],
      )
    ).rows[0];
    if (
      !current ||
      current.generation !== generation ||
      current.asset_generation !== asset.generation ||
      current.mode === "none" ||
      current.status !== "preparing"
    )
      return;
    const row = await db.query(
      "UPDATE legacy_mp4_exports SET processing_token=$3,processing_started_at=now() WHERE asset_id=$1 AND generation=$2 AND (processing_token IS NULL OR processing_started_at<now()-interval '5 minutes') RETURNING *",
      [assetId, generation, token],
    );
    if (!row.rowCount) throw Error("Legacy MP4 lease active");
    const prefix = `assets/${assetId}/legacy-mp4/${generation}/${token}`;
    await db.query(
      "INSERT INTO legacy_mp4_attempts(token,asset_id,generation,output_prefix) VALUES($1,$2,$3,$4)",
      [token, assetId, generation, prefix],
    );
    return { asset, mode: current.mode, prefix };
  });
  if (!claimed) return;
  const { asset, mode, prefix } = claimed,
    controller = new AbortController();
  legacyMP4Controllers.add(controller);
  const cancel = () => controller.abort();
  job.signal?.addEventListener("abort", cancel, { once: true });
  if (job.signal?.aborted) cancel();
  let directory: string | undefined,
    published = false,
    writesConfirmed = false,
    acknowledged = true,
    heartbeatBusy = false;
  const timer = setInterval(async () => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    try {
      const r = await pool.query(
        `UPDATE legacy_mp4_exports m SET processing_started_at=now() WHERE asset_id=$1 AND generation=$2 AND processing_token=$3 AND status='preparing'
   AND EXISTS(SELECT 1 FROM assets a WHERE a.id=m.asset_id AND a.status='ready' AND a.generation=$4)`,
        [assetId, generation, token, asset.generation],
      );
      if (!r.rowCount) cancel();
    } catch {
      cancel();
    } finally {
      heartbeatBusy = false;
    }
  }, 2000);
  try {
    directory = await mkdtemp(join(tmpdir(), "legacy-mp4-"));
    const source = join(directory, "source");
    await downloadObject(asset.source_key, source, controller.signal);
    const files = await encode(
      source,
      directory,
      mode,
      asset.variants,
      controller.signal,
      asset.compat_settings.normalize_audio,
    );
    for (const file of files) {
      const confirmed = await uploadFile(
        `${prefix}/${file.name}`,
        join(directory, file.name),
        controller.signal,
      );
      acknowledged = confirmed === true && acknowledged;
    }
    writesConfirmed = acknowledged;
    controller.signal.throwIfAborted();
    published = await transaction(async (db) => {
      if (
        !(
          await db.query(
            "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
            [assetId, asset.generation],
          )
        ).rowCount
      )
        return false;
      const result = await db.query(
        "UPDATE legacy_mp4_exports SET status='ready',output_prefix=$4,files=$5,error_code=NULL WHERE asset_id=$1 AND generation=$2 AND processing_token=$3 AND status='preparing'",
        [assetId, generation, token, prefix, JSON.stringify(files)],
      );
      if (!result.rowCount) return false;
      await legacyMP4Event(db, assetId, "video.asset.static_renditions.ready");
      return true;
    });
  } catch (error) {
    const derivedQuota = isDerivedStorageLimit(error);
    if (derivedQuota) writesConfirmed = acknowledged;
    if (
      derivedQuota ||
      error instanceof InvalidMediaError ||
      job.retryCount >= job.retryLimit
    )
      await transaction(async (db) => {
        if (
          !(
            await db.query(
              "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
              [assetId, asset.generation],
            )
          ).rowCount
        )
          return;
        const r = await db.query(
          "UPDATE legacy_mp4_exports SET status='errored',error_code=$4 WHERE asset_id=$1 AND generation=$2 AND processing_token=$3 AND status='preparing'",
          [
            assetId,
            generation,
            token,
            derivedQuota
              ? "ENVIRONMENT_DERIVED_LIMIT"
              : "MP4_PROCESSING_FAILED",
          ],
        );
        if (r.rowCount)
          await legacyMP4Event(
            db,
            assetId,
            "video.asset.static_renditions.errored",
          );
      });
    else if (
      (
        await pool.query(
          "SELECT 1 FROM legacy_mp4_exports m JOIN assets a ON a.id=m.asset_id WHERE m.asset_id=$1 AND m.generation=$2 AND m.processing_token=$3 AND m.status='preparing' AND a.status='ready' AND a.generation=$4",
          [assetId, generation, token, asset.generation],
        )
      ).rowCount
    )
      throw error;
  } finally {
    clearInterval(timer);
    job.signal?.removeEventListener("abort", cancel);
    legacyMP4Controllers.delete(controller);
    try {
      // Persist known writer completion independently of cleanup availability.
      // No further PUT can be started after entering this finalization block.
      await pool.query(
        `UPDATE legacy_mp4_attempts SET next_cleanup_at=now()+interval '5 minutes',
         writer_finished_at=CASE WHEN $2 THEN COALESCE(writer_finished_at,clock_timestamp()) ELSE writer_finished_at END WHERE token=$1`,
        [token, writesConfirmed],
      );
      if (!published)
        published =
          (
            await pool.query(
              "SELECT output_prefix FROM legacy_mp4_exports WHERE asset_id=$1",
              [assetId],
            )
          ).rows[0]?.output_prefix === prefix;
      // The sweeper excludes published prefixes. Unknown writers remain durable;
      // acknowledged writers can expire only after a later confirmed sweep.
      if (!published) await deletePrefix(prefix + "/");
    } finally {
      await pool.query(
        "UPDATE legacy_mp4_exports SET processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1 AND processing_token=$2",
        [assetId, token],
      );
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
}
export async function processLegacyMP4Cleanup(
  job: JobWithMetadata<LegacyMP4Job>,
) {
  const { assetId, generation } = job.data;
  const current = (
    await pool.query(
      "SELECT generation,mode FROM legacy_mp4_exports WHERE asset_id=$1",
      [assetId],
    )
  ).rows[0];
  if (current?.generation === generation && current.mode !== "none") return;
  const active = await pool.query(
    `SELECT 1 FROM legacy_mp4_attempts t JOIN legacy_mp4_exports m ON m.asset_id=t.asset_id
  WHERE t.asset_id=$1 AND t.generation=$2 AND t.token=m.processing_token AND m.processing_started_at>now()-interval '5 minutes'`,
    [assetId, generation],
  );
  if (active.rowCount)
    throw Error("Legacy MP4 cancellation is still completing");
  await deletePrefix(`assets/${assetId}/legacy-mp4/${generation}/`);
  await pool.query(
    "UPDATE legacy_mp4_attempts SET next_cleanup_at=now()+interval '5 minutes' WHERE asset_id=$1 AND generation=$2",
    [assetId, generation],
  );
  // A sent receipt proves dispatch, not successful storage cleanup. Preserve
  // that distinction for history retention and do not renew the first success.
  await pool.query(
    "UPDATE legacy_mp4_outbox SET completed_at=COALESCE(completed_at,clock_timestamp()) WHERE asset_id=$1 AND generation=$2 AND kind='legacy-mp4-cleanup'",
    [assetId, generation],
  );
}
