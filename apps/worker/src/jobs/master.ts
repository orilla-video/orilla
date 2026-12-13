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
import { config } from "../../../../packages/core/infrastructure/config.js";
import {
  deletePrefix,
  downloadObject,
  uploadFile,
} from "../../../../packages/core/infrastructure/storage.js";
import {
  createMasterGrant,
  masterEvent,
} from "../../../../packages/core/assets/master.js";
import { encodeMaster } from "../../../../packages/media/processing/master.js";
import { InvalidMediaError } from "../../../../packages/media/processing/encode.js";
export type MasterJob = { exportId: string; generation: number };
export const masterControllers = new Set<AbortController>();
export async function processMaster(
  job: JobWithMetadata<MasterJob>,
  encode = encodeMaster,
) {
  const { exportId: id, generation } = job.data,
    token = randomUUID();
  const claimed = await transaction(async (db) => {
    const parent = await db.query(
      "SELECT a.* FROM assets a JOIN master_exports m ON m.asset_id=a.id WHERE m.id=$1 AND a.status='ready' AND a.generation=m.asset_generation FOR UPDATE OF a",
      [id],
    );
    if (!parent.rowCount) return;
    const result = await db.query(
      `UPDATE master_exports SET processing_token=$3,processing_started_at=now() WHERE id=$1 AND generation=$2 AND status='preparing'
   AND (processing_token IS NULL OR processing_started_at<now()-interval '5 minutes') RETURNING *`,
      [id, generation, token],
    );
    if (!result.rowCount) {
      const current = (
        await db.query(
          "SELECT status,generation FROM master_exports WHERE id=$1",
          [id],
        )
      ).rows[0];
      if (current?.status === "preparing" && current.generation === generation)
        throw new Error("Master lease active");
      return;
    }
    const prefix = `assets/${parent.rows[0].id}/masters/${id}/${generation}/${token}`;
    await db.query(
      "INSERT INTO master_attempts(token,export_id,output_prefix,generation) VALUES($1,$2,$3,$4)",
      [token, id, prefix, generation],
    );
    return { asset: parent.rows[0], prefix };
  });
  if (!claimed) return;
  const { asset, prefix } = claimed,
    controller = new AbortController();
  masterControllers.add(controller);
  const cancel = () => controller.abort();
  job.signal?.addEventListener("abort", cancel, { once: true });
  if (job.signal?.aborted) cancel();
  let directory: string | undefined,
    published = false,
    writesConfirmed = true,
    heartbeatBusy = false;
  const heartbeat = setInterval(async () => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    try {
      const result = await pool.query(
        `UPDATE master_exports m SET processing_started_at=now() WHERE m.id=$1 AND m.generation=$2 AND m.processing_token=$3 AND m.status='preparing'
   AND EXISTS(SELECT 1 FROM assets a WHERE a.id=m.asset_id AND a.status='ready' AND a.generation=$4)`,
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
    directory = await mkdtemp(join(tmpdir(), "master-export-"));
    const source = join(directory, "source"),
      output = join(directory, "master.mp4");
    await downloadObject(asset.source_key, source, controller.signal);
    await encode(
      source,
      output,
      asset.variants,
      controller.signal,
      asset.compat_settings.normalize_audio,
    );
    writesConfirmed = false;
    writesConfirmed = await uploadFile(
      prefix + "/master.mp4",
      output,
      controller.signal,
    );
    controller.signal.throwIfAborted();
    published = await transaction(async (db) => {
      const parent = await db.query(
        "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
        [asset.id, asset.generation],
      );
      if (!parent.rowCount) return false;
      const expires = Math.floor(Date.now() / 1000) + 86400;
      const grant = await createMasterGrant(
        {
          assetId: asset.id,
          tenantId: asset.tenant_id,
          generation: asset.generation,
          exportId: id,
          exportGeneration: generation,
        },
        expires,
      );
      const url = `${config.publicUrl}/masters/${asset.id}/${id}/master.mp4?token=${encodeURIComponent(grant)}`;
      const result = await db.query(
        `UPDATE master_exports SET status='ready',output_prefix=$4,url=$5,expires_at=to_timestamp($6),error_code=NULL
    WHERE id=$1 AND generation=$2 AND processing_token=$3 AND status='preparing'`,
        [id, generation, token, prefix, url, expires],
      );
      if (!result.rowCount) return false;
      await masterEvent(db, id, "video.asset.master.ready");
      return true;
    });
  } catch (error) {
    const derivedQuota = isDerivedStorageLimit(error);
    if (derivedQuota) writesConfirmed = true;
    if (
      derivedQuota ||
      error instanceof InvalidMediaError ||
      job.retryCount >= job.retryLimit
    ) {
      await transaction(async (db) => {
        if (
          !(
            await db.query(
              "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
              [asset.id, asset.generation],
            )
          ).rowCount
        )
          return;
        const result = await db.query(
          "UPDATE master_exports SET status='errored',error_code=$4 WHERE id=$1 AND generation=$2 AND processing_token=$3 AND status='preparing'",
          [
            id,
            generation,
            token,
            derivedQuota
              ? "ENVIRONMENT_DERIVED_LIMIT"
              : "MASTER_PROCESSING_FAILED",
          ],
        );
        if (result.rowCount)
          await masterEvent(db, id, "video.asset.master.errored");
      });
    } else {
      const live = await pool.query(
        "SELECT m.id FROM master_exports m JOIN assets a ON a.id=m.asset_id WHERE m.id=$1 AND m.generation=$2 AND m.processing_token=$3 AND m.status='preparing' AND a.status='ready' AND a.generation=$4",
        [id, generation, token, asset.generation],
      );
      if (live.rowCount) throw error;
    }
  } finally {
    clearInterval(heartbeat);
    job.signal?.removeEventListener("abort", cancel);
    masterControllers.delete(controller);
    try {
      await pool.query(
        `UPDATE master_attempts SET next_cleanup_at=now()+interval '5 minutes',
         writer_finished_at=CASE WHEN $2 THEN COALESCE(writer_finished_at,clock_timestamp()) ELSE writer_finished_at END WHERE token=$1`,
        [token, writesConfirmed],
      );
      if (!published)
        published =
          (
            await pool.query(
              "SELECT output_prefix FROM master_exports WHERE id=$1",
              [id],
            )
          ).rows[0]?.output_prefix === prefix;
      if (!published) await deletePrefix(prefix + "/");
    } finally {
      await pool.query(
        "UPDATE master_exports SET processing_token=NULL,processing_started_at=NULL WHERE id=$1 AND processing_token=$2",
        [id, token],
      );
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
}
export async function processMasterCleanup(job: JobWithMetadata<MasterJob>) {
  const { exportId: id, generation } = job.data;
  const row = (
    await pool.query(
      "SELECT *,processing_started_at>now()-interval '5 minutes' AS lease_active FROM master_exports WHERE id=$1",
      [id],
    )
  ).rows[0];
  if (!row || row.status !== "deleting" || row.generation !== generation)
    return;
  if (row.processing_token && row.lease_active)
    throw new Error("Master cancellation is still completing");
  await deletePrefix(`assets/${row.asset_id}/masters/${id}/`);
  await pool.query(
    "UPDATE master_exports SET status='deleted',output_prefix=NULL,url=NULL,processing_token=NULL,processing_started_at=NULL WHERE id=$1 AND generation=$2 AND status='deleting'",
    [id, generation],
  );
}
