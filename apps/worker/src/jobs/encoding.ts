import { config } from "../../../../packages/core/infrastructure/config.js";
import { isDerivedStorageLimit } from "../../../../packages/core/infrastructure/storage-write-intents.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWithMetadata } from "pg-boss";
import { overlaysFromInputInfo } from "../../../../packages/core/assets/overlays.js";
import { prepareOverlaySource } from "../../../../packages/media/processing/overlays.js";
import { prepareTestSource } from "../../../../packages/media/processing/test-source.js";
import {
  recordPrimaryIngest,
  measurePrimaryIngest,
} from "../../../../packages/core/usage/usage-ingest.js";
import { trimVideo } from "../../../../packages/media/processing/clips.js";
import { publishInputFile } from "../../../../packages/core/assets/inputs.js";
import { languageName } from "../../../../packages/core/assets/language.js";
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
  downloadSource,
  SourceError,
} from "../../../../packages/media/processing/ingest.js";
import { prepareRemoteSource } from "../../../../packages/media/hls/remote-source.js";
import {
  encodeVideo,
  InvalidMediaError,
} from "../../../../packages/media/processing/encode.js";
import type { Asset } from "../../../../packages/core/types.js";
import { encodingLeaseMinutes, type AssetJob } from "./asset-job.js";

export const encodingControllers = new Set<AbortController>();

export async function processEncoding(
  job: JobWithMetadata<AssetJob>,
  ingest = downloadSource,
) {
  const { assetId, generation } = job.data;
  const token = randomUUID();
  const claimed = await pool.query<Asset>(
    `UPDATE assets SET processing_token=$3,processing_started_at=now()
    WHERE id=$1 AND generation=$2 AND status='processing'
    AND (processing_token IS NULL OR processing_started_at < now()-interval '${encodingLeaseMinutes} minutes') RETURNING *`,
    [assetId, generation, token],
  );
  if (!claimed.rowCount) {
    const state = await pool.query(
      "SELECT status,generation,processing_token FROM assets WHERE id=$1",
      [assetId],
    );
    if (
      state.rows[0]?.status === "processing" &&
      state.rows[0]?.generation === generation
    )
      throw new Error("Asset already has an active encoding lease");
    return; // tombstone, newer generation or already published
  }
  const controller = new AbortController();
  encodingControllers.add(controller);
  const cancel = () => controller.abort();
  job.signal?.addEventListener("abort", cancel, { once: true });
  if (job.signal?.aborted) controller.abort();
  let workDir: string | undefined;
  const prefix = `assets/${assetId}/outputs/${generation}/${token}`;
  let published = false;
  let sourceSaved = false;
  const sourcePrefix = `assets/${assetId}/sources/${generation}/${token}`;
  let heartbeatBusy = false;
  const heartbeat = setInterval(async () => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    try {
      const lease = await pool.query(
        "UPDATE assets SET processing_started_at=now() WHERE id=$1 AND generation=$2 AND status='processing' AND processing_token=$3",
        [assetId, generation, token],
      );
      if (!lease.rowCount) controller.abort();
    } catch {
      controller.abort();
    } finally {
      heartbeatBusy = false;
    }
  }, 2000);
  try {
    workDir = await mkdtemp(join(tmpdir(), "video-encode-"));
    const input = join(workDir, "source");
    const asset = claimed.rows[0];
    const reserveSource = async (size: number) => {
      if (!Number.isSafeInteger(size) || size < 1)
        throw new InvalidMediaError("Invalid source size");
      const reserved = await pool.query(
        `UPDATE assets SET source_reserved_bytes=GREATEST(source_reserved_bytes,$4::bigint)
         WHERE id=$1 AND generation=$2 AND status='processing' AND processing_token=$3`,
        [assetId, generation, token, size],
      );
      if (!reserved.rowCount) controller.abort();
      controller.signal.throwIfAborted();
    };
    const sourceBudget = Math.min(
      config.maxBytes,
      Number(asset.source_reserved_bytes ?? config.maxBytes),
    );
    if ((asset.clip_spec || asset.source_url) && !asset.source_ingested_at) {
      let size: number;
      let acceptedBytes: number | undefined;
      if (asset.clip_spec) {
        const original = join(workDir, "original");
        await downloadObject(
          asset.clip_spec.source_key,
          original,
          controller.signal,
        );
        await trimVideo(
          original,
          input + ".mp4",
          asset.clip_spec.start_time,
          asset.clip_spec.end_time,
          controller.signal,
        );
        // Explicit container extension for FFmpeg, then feed the common pipeline path.
        await rename(input + ".mp4", input);
        size = (await stat(input)).size;
      } else {
        const source = await prepareRemoteSource(
          asset.source_url!,
          input,
          ingest,
          {
            signal: controller.signal,
            maxBytes: sourceBudget,
          },
        );
        size = source.size;
        acceptedBytes = source.acceptedBytes;
      }
      controller.signal.throwIfAborted();
      // Attempt-specific source keys fence a superseded worker from replacing the winning source.
      const sourceKey = `${sourcePrefix}/source`;
      await reserveSource(size);
      await uploadFile(sourceKey, input, controller.signal);
      controller.signal.throwIfAborted();
      const saved = await transaction(async (db) => {
        const result = await db.query(
          `UPDATE assets SET source_key=$4,source_size=$5,source_ingested_at=clock_timestamp(),source_url=NULL
          WHERE id=$1 AND generation=$2 AND status='processing' AND processing_token=$3`,
          [assetId, generation, token, sourceKey, size],
        );
        if (result.rowCount && !asset.clip_spec)
          await recordPrimaryIngest(
            db,
            assetId,
            generation,
            "url_import",
            acceptedBytes,
          );
        return result;
      });
      if (!saved.rowCount) return;
      sourceSaved = true;
    } else await downloadObject(asset.source_key, input, controller.signal);
    controller.signal.throwIfAborted();
    let encodingInput = input,
      testSourceKey: string | undefined,
      testSourceSize: number | undefined;
    let original: Awaited<ReturnType<typeof prepareTestSource>> | undefined;
    const overlays = overlaysFromInputInfo(asset.input_info);
    if (overlays.length) {
      const images = [];
      for (const [at, overlay] of overlays.entries()) {
        controller.signal.throwIfAborted();
        const path = join(workDir, `overlay-${at}`);
        await ingest(overlay.url, path, {
          signal: controller.signal,
          maxBytes: 10 * 1024 ** 2,
          timeoutMs: 60000,
        });
        images.push({ path, settings: overlay.overlay_settings });
      }
      encodingInput = join(workDir, "overlay-source.mp4");
      original = await prepareOverlaySource(
        input,
        encodingInput,
        images,
        controller.signal,
      );
      testSourceKey = `${prefix}/overlay-source.mp4`;
      testSourceSize = (await stat(encodingInput)).size;
      await reserveSource(testSourceSize);
      await uploadFile(testSourceKey, encodingInput, controller.signal);
    }
    if (asset.compat_settings.test === true) {
      const beforeTest = encodingInput;
      encodingInput = join(workDir, "test-source.mp4");
      const testOriginal = await prepareTestSource(
        beforeTest,
        encodingInput,
        controller.signal,
      );
      original ??= testOriginal;
      testSourceKey = `${prefix}/test-source.mp4`;
      testSourceSize = (await stat(encodingInput)).size;
      await reserveSource(testSourceSize);
      await uploadFile(testSourceKey, encodingInput, controller.signal);
    }
    const output = await encodeVideo(encodingInput, join(workDir, "output"), {
      signal: controller.signal,
      maxResolutionTier: asset.compat_settings.max_resolution_tier,
      normalizeAudio: asset.compat_settings.normalize_audio,
    });
    for (const file of output.files) {
      controller.signal.throwIfAborted();
      await uploadFile(
        `${prefix}/${file}`,
        join(output.directory, file),
        controller.signal,
      );
    }
    controller.signal.throwIfAborted();
    const highest = [...output.variants].sort(
      (a, b) => b.width * b.height - a.width * a.height,
    )[0];
    const mediaTracks = [
      ...(highest?.width && highest.height
        ? [
            {
              id: randomUUID(),
              type: "video",
              status: "ready",
              duration: output.duration,
              max_width: highest.width,
              max_height: highest.height,
              max_frame_rate: Math.max(
                ...output.variants.map((v) => v.frameRate!),
              ),
            },
          ]
        : []),
      ...(output.hasAudio
        ? [
            {
              id: randomUUID(),
              type: "audio",
              status: "ready",
              duration: output.duration,
              max_channels: output.audioChannels,
              primary: true,
              ...(typeof asset.input_info?.[0]?.settings?.language_code ===
              "string"
                ? { language_code: asset.input_info[0].settings.language_code }
                : {}),
              name:
                typeof asset.input_info?.[0]?.settings?.name === "string"
                  ? asset.input_info[0].settings.name
                  : typeof asset.input_info?.[0]?.settings?.language_code ===
                      "string"
                    ? languageName(asset.input_info[0].settings.language_code)
                    : "Default",
            },
          ]
        : []),
    ];
    published = await transaction(async (db) => {
      const result = await db.query(
        `UPDATE assets SET status='ready',output_prefix=$4,output_files=$5,variants=$6,duration=$7,
        media_tracks=$8,error_code=NULL,processing_token=NULL,processing_started_at=NULL,
        source_key=COALESCE($9,source_key),source_size=COALESCE($10,source_size)
        WHERE id=$1 AND generation=$2 AND status='processing' AND processing_token=$3`,
        [
          assetId,
          generation,
          token,
          prefix,
          JSON.stringify(output.files),
          JSON.stringify(output.variants),
          output.duration,
          JSON.stringify(mediaTracks),
          testSourceKey ?? null,
          testSourceSize ?? null,
        ],
      );
      if (!result.rowCount) return false;
      await measurePrimaryIngest(
        db,
        assetId,
        generation,
        original?.sourceDuration ?? output.duration,
      );
      if (original?.inputFile ?? output.inputFile)
        await publishInputFile(
          db,
          assetId,
          (original?.inputFile ?? output.inputFile)!,
        );
      await db.query(
        "INSERT INTO asset_events(asset_id,generation,type) VALUES($1,$2,'ready')",
        [assetId, generation],
      );
      return true;
    });
  } catch (error) {
    const derivedQuota = isDerivedStorageLimit(error);
    const sourceQuota =
      (error as { code?: string })?.code === "P7503" ||
      (error instanceof SourceError &&
        error.code === "SOURCE_TOO_LARGE" &&
        Number(claimed.rows[0].source_reserved_bytes ?? config.maxBytes) <
          config.maxBytes);
    const terminal =
      derivedQuota ||
      sourceQuota ||
      error instanceof InvalidMediaError ||
      (error instanceof SourceError && error.permanent) ||
      job.retryCount >= job.retryLimit;
    if (terminal) {
      await transaction(async (db) => {
        const result = await db.query(
          `UPDATE assets SET status='errored',error_code=$4
          WHERE id=$1 AND generation=$2 AND status='processing' AND processing_token=$3`,
          [
            assetId,
            generation,
            token,
            derivedQuota
              ? "ENVIRONMENT_DERIVED_LIMIT"
              : sourceQuota
                ? "ENVIRONMENT_SOURCE_LIMIT"
                : error instanceof InvalidMediaError
                  ? "INVALID_MEDIA"
                  : error instanceof SourceError
                    ? error.code
                    : "PROCESSING_FAILED",
          ],
        );
        if (result.rowCount)
          await db.query(
            "INSERT INTO asset_events(asset_id,generation,type) VALUES($1,$2,'errored')",
            [assetId, generation],
          );
      });
    } else {
      const state = await pool.query(
        "SELECT status,generation FROM assets WHERE id=$1",
        [assetId],
      );
      if (
        state.rows[0]?.status === "processing" &&
        state.rows[0]?.generation === generation
      )
        throw error;
    }
  } finally {
    clearInterval(heartbeat);
    job.signal?.removeEventListener("abort", cancel);
    encodingControllers.delete(controller);
    // Keep the lease until every upload has finished and unsuccessful objects have been removed.
    // A concurrent deletion waits for this; the publishing CAS can never revive its tombstone.
    try {
      if (!published || !sourceSaved) {
        const authoritative = (
          await pool.query(
            "SELECT output_prefix,source_key FROM assets WHERE id=$1 FOR UPDATE",
            [assetId],
          )
        ).rows[0];
        published ||= authoritative?.output_prefix === prefix;
        sourceSaved ||=
          authoritative?.source_key?.startsWith(sourcePrefix + "/") === true;
      }
      if (!published) await deletePrefix(prefix + "/");
      if (!sourceSaved) await deletePrefix(sourcePrefix + "/");
    } finally {
      await pool.query(
        "UPDATE assets SET processing_token=NULL,processing_started_at=NULL WHERE id=$1 AND processing_token=$2",
        [assetId, token],
      );
      if (workDir) await rm(workDir, { recursive: true, force: true });
    }
  }
}
