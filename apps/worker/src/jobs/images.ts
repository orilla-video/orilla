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
import {
  renderImage,
  ImageParameterError,
} from "../../../../packages/media/processing/images.js";
import { InvalidMediaError } from "../../../../packages/media/processing/encode.js";
export type ImageJob = { imageId: string };
export const imageControllers = new Set<AbortController>();
export async function processImage(
  job: JobWithMetadata<ImageJob>,
  render = renderImage,
) {
  const id = job.data.imageId,
    token = randomUUID();
  const claimed = await transaction(async (db) => {
    const parent = await db.query(
      "SELECT a.* FROM assets a JOIN image_cache i ON i.asset_id=a.id WHERE i.id=$1 AND a.status='ready' AND a.generation=i.generation FOR UPDATE OF a",
      [id],
    );
    if (!parent.rowCount) return;
    const row = await db.query(
      "UPDATE image_cache SET processing_token=$2,processing_started_at=now() WHERE id=$1 AND status='preparing' AND (processing_token IS NULL OR processing_started_at<now()-interval '5 minutes') RETURNING *",
      [id, token],
    );
    if (!row.rowCount) {
      if (
        (await db.query("SELECT status FROM image_cache WHERE id=$1", [id]))
          .rows[0]?.status === "preparing"
      )
        throw new Error("Image lease active");
      return;
    }
    const prefix = `assets/${parent.rows[0].id}/images/${id}/${token}`;
    await db.query(
      "INSERT INTO image_attempts(token,image_id,output_prefix,generation) VALUES($1,$2,$3,$4)",
      [token, id, prefix, parent.rows[0].generation],
    );
    return { asset: parent.rows[0], row: row.rows[0], prefix };
  });
  if (!claimed) return;
  const { asset, row, prefix } = claimed,
    controller = new AbortController();
  imageControllers.add(controller);
  const cancel = () => controller.abort();
  job.signal?.addEventListener("abort", cancel, { once: true });
  if (job.signal?.aborted) cancel();
  let directory: string | undefined,
    published = false,
    writesConfirmed = true,
    busy = false;
  const heartbeat = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await pool.query(
        "UPDATE image_cache i SET processing_started_at=now() WHERE i.id=$1 AND i.processing_token=$2 AND i.status='preparing' AND EXISTS(SELECT 1 FROM assets a WHERE a.id=i.asset_id AND a.status='ready' AND a.generation=i.generation)",
        [id, token],
      );
      if (!r.rowCount) cancel();
    } catch {
      cancel();
    } finally {
      busy = false;
    }
  }, 2000);
  try {
    directory = await mkdtemp(join(tmpdir(), "video-image-"));
    const source = join(directory, "source"),
      filename = `image.${row.options.format}`,
      output = join(directory, filename);
    await downloadObject(asset.source_key, source, controller.signal);
    const metadata = await render(
      source,
      output,
      row.options,
      controller.signal,
    );
    writesConfirmed = false;
    writesConfirmed = await uploadFile(
      `${prefix}/${filename}`,
      output,
      controller.signal,
    );
    controller.signal.throwIfAborted();
    published = await transaction(async (db) => {
      if (
        !(
          await db.query(
            "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
            [asset.id, asset.generation],
          )
        ).rowCount
      )
        return false;
      return Boolean(
        (
          await db.query(
            "UPDATE image_cache SET status='ready',output_prefix=$3,metadata=$4,error_code=NULL WHERE id=$1 AND processing_token=$2 AND status='preparing'",
            [id, token, prefix, JSON.stringify(metadata)],
          )
        ).rowCount,
      );
    });
  } catch (error) {
    const derivedQuota = isDerivedStorageLimit(error);
    if (derivedQuota) writesConfirmed = true;
    if (
      derivedQuota ||
      error instanceof ImageParameterError ||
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
        await db.query(
          "UPDATE image_cache SET status='errored',sent_at=now(),error_code=$3 WHERE id=$1 AND processing_token=$2 AND status='preparing'",
          [
            id,
            token,
            derivedQuota
              ? "ENVIRONMENT_DERIVED_LIMIT"
              : error instanceof ImageParameterError
                ? "INVALID_PARAMETER"
                : "IMAGE_PROCESSING_FAILED",
          ],
        );
      });
    } else if (
      (
        await pool.query(
          "SELECT i.id FROM image_cache i JOIN assets a ON a.id=i.asset_id WHERE i.id=$1 AND i.processing_token=$2 AND i.status='preparing' AND a.status='ready' AND a.generation=i.generation",
          [id, token],
        )
      ).rowCount
    )
      throw error;
  } finally {
    clearInterval(heartbeat);
    job.signal?.removeEventListener("abort", cancel);
    imageControllers.delete(controller);
    try {
      await pool.query(
        `UPDATE image_attempts SET next_cleanup_at=now()+interval '5 minutes',
         writer_finished_at=CASE WHEN $2 THEN COALESCE(writer_finished_at,clock_timestamp()) ELSE writer_finished_at END WHERE token=$1`,
        [token, writesConfirmed],
      );
      // Wait for an ambiguous publish COMMIT to resolve before deleting its objects.
      if (!published)
        published =
          (
            await pool.query(
              "SELECT output_prefix FROM image_cache WHERE id=$1 FOR UPDATE",
              [id],
            )
          ).rows[0]?.output_prefix === prefix;
      if (!published) await deletePrefix(prefix + "/");
    } finally {
      await pool.query(
        "UPDATE image_cache SET processing_token=NULL,processing_started_at=NULL WHERE id=$1 AND processing_token=$2",
        [id, token],
      );
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
}
