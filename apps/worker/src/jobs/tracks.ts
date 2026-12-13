import {
  recordAuxiliaryIngest,
  measureAuxiliaryIngest,
} from "../../../../packages/core/usage/usage-auxiliary.js";
import { isDerivedStorageLimit } from "../../../../packages/core/infrastructure/storage-write-intents.js";
import { abortTrackMultipart } from "../../../../packages/core/assets/track-uploads.js";
import { ensureAudioPresentation } from "./audio-presentation.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWithMetadata } from "pg-boss";
import { publishTextInputFile } from "../../../../packages/core/assets/inputs.js";
import {
  pool,
  transaction,
} from "../../../../packages/core/infrastructure/db.js";
import {
  deletePrefix,
  uploadFile,
} from "../../../../packages/core/infrastructure/storage.js";
import { downloadObject } from "../../../../packages/core/infrastructure/storage.js";
import { encodeAlternateAudio } from "../../../../packages/media/audio/alternate-audio.js";
import { InvalidMediaError } from "../../../../packages/media/processing/process.js";
import type { InputFile } from "../../../../packages/core/assets/inputs.js";
import { trackEvent } from "../../../../packages/core/assets/tracks.js";
import {
  normalizeCaptions,
  InvalidCaptions,
} from "../../../../packages/media/processing/captions.js";
import {
  downloadSource,
  SourceError,
} from "../../../../packages/media/processing/ingest.js";

export type TrackJob = { trackId: string; generation: number };
export const trackControllers = new Set<AbortController>();
export async function processTrack(
  job: JobWithMetadata<TrackJob>,
  ingest = downloadSource,
) {
  const { trackId: id, generation } = job.data,
    token = randomUUID();
  // All multi-row transactions lock parent before child, including publish/delete/reconcile.
  const claimed = await transaction(async (db) => {
    const parent = await db.query(
      "SELECT a.* FROM assets a JOIN text_tracks r ON r.asset_id=a.id WHERE r.id=$1 AND a.status='ready' FOR UPDATE OF a",
      [id],
    );
    if (!parent.rowCount) return;
    const result = await db.query(
      `UPDATE text_tracks SET processing_token=$3,processing_started_at=now()
      WHERE id=$1 AND generation=$2 AND status='preparing'
      AND (processing_token IS NULL OR processing_started_at<now()-interval '5 minutes') RETURNING *`,
      [id, generation, token],
    );
    if (!result.rowCount) {
      const row = (
        await db.query(
          "SELECT status,generation FROM text_tracks WHERE id=$1",
          [id],
        )
      ).rows[0];
      if (row?.status === "preparing" && row.generation === generation)
        throw new Error("Text track lease active");
      return;
    }
    const prefix = `assets/${parent.rows[0].id}/tracks/${id}/${generation}/${token}`;
    await db.query(
      "INSERT INTO track_attempts(token,track_id,output_prefix,generation) VALUES($1,$2,$3,$4)",
      [token, id, prefix, generation],
    );
    return { asset: parent.rows[0], track: result.rows[0], prefix };
  });
  if (!claimed) return;
  const { asset, track } = claimed;
  const controller = new AbortController();
  trackControllers.add(controller);
  const cancel = () => controller.abort();
  job.signal?.addEventListener("abort", cancel, { once: true });
  if (job.signal?.aborted) cancel();
  const prefix = claimed.prefix;
  let directory: string | undefined,
    published = false,
    retainedSource = false,
    acknowledged = true,
    writesConfirmed = false,
    heartbeatBusy = false;
  const write = async (...args: Parameters<typeof uploadFile>) => {
    const confirmed = await uploadFile(...args);
    acknowledged = confirmed === true && acknowledged;
  };
  const heartbeat = setInterval(async () => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    try {
      const result = await pool.query(
        `UPDATE text_tracks r SET processing_started_at=now()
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
    directory = await mkdtemp(join(tmpdir(), "text-track-"));
    const source = join(directory, "source"),
      path = join(directory, "track.vtt");
    let inputFile: InputFile,
      audioMetadata:
        | {
            channels: number;
            duration: number;
            sourceDuration: number;
            files: string[];
            sourceKey: string;
          }
        | undefined;
    let sourceLoaded = false;
    if (!track.source_key && track.source_url) {
      await ingest(track.source_url, source, {
        signal: controller.signal,
        ...(track.track_type === "text"
          ? { maxBytes: 5 * 1024 * 1024, timeoutMs: 120000 }
          : {}),
      });
      controller.signal.throwIfAborted();
      const sourceKey = `${prefix}/original`,
        size = (await stat(source)).size;
      await write(sourceKey, source, controller.signal);
      controller.signal.throwIfAborted();
      const accepted = await transaction(async (db) => {
        const parent = await db.query(
          "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
          [asset.id, asset.generation],
        );
        if (!parent.rowCount) return false;
        const updated = await db.query(
          `UPDATE text_tracks SET source_key=$4,source_url=NULL,source_ingested_at=clock_timestamp(),source_size=$5,source_kind='url_import',is_internal_source=false
          WHERE id=$1 AND generation=$2 AND processing_token=$3 AND status='preparing'`,
          [id, generation, token, sourceKey, size],
        );
        if (!updated.rowCount) return false;
        await recordAuxiliaryIngest(db, id, generation);
        return true;
      });
      if (!accepted) return;
      track.source_key = sourceKey;
      track.source_url = null;
      sourceLoaded = true;
    }
    if (track.track_type === "audio") {
      if (!track.source_key)
        throw new InvalidMediaError("Audio source missing.");
      if (!sourceLoaded)
        await downloadObject(track.source_key, source, controller.signal);
      const output = await encodeAlternateAudio(
        source,
        join(directory, "output"),
        Number(asset.duration),
        {
          startTime: Number(track.clip_start_time),
          normalizeAudio: asset.compat_settings.normalize_audio,
          signal: controller.signal,
        },
      );
      const files = output.files.filter((file) => file !== "master.m3u8");
      for (const file of files)
        await write(
          `${prefix}/${file}`,
          join(output.directory, file),
          controller.signal,
        );
      // Upload sessions and inherited references can be retired independently.
      // Materialize their bytes in the winning attempt before releasing the ref.
      const sourceKey = `${prefix}/original`;
      if (track.source_key !== sourceKey)
        await write(sourceKey, source, controller.signal);
      await ensureAudioPresentation(asset, controller.signal);
      inputFile = output.inputFile;
      audioMetadata = {
        channels: output.audioChannels,
        duration: output.duration,
        sourceDuration: output.sourceDuration,
        files,
        sourceKey,
      };
    } else {
      let normalized, containerFormat: string;
      if (track.source_text !== null) {
        normalized = normalizeCaptions(Buffer.from(track.source_text), {
          allowEmpty: true,
        });
        containerFormat = "webvtt";
      } else {
        if (!track.source_key)
          throw new InvalidCaptions("CAPTION_SOURCE_MISSING");
        if (!sourceLoaded)
          await downloadObject(track.source_key, source, controller.signal);
        const bytes = await readFile(source);
        normalized = normalizeCaptions(bytes);
        containerFormat = /^WEBVTT(?:[ \t]|\r?\n|$)/.test(
          bytes.toString("utf8").replace(/^\uFEFF/, ""),
        )
          ? "webvtt"
          : "srt";
      }
      await writeFile(path, normalized.text);
      await write(`${prefix}/track.vtt`, path, controller.signal);
      inputFile = { container_format: containerFormat };
    }
    writesConfirmed = acknowledged;
    controller.signal.throwIfAborted();
    published = await transaction(async (db) => {
      const parent = await db.query(
        "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
        [asset.id, asset.generation],
      );
      if (!parent.rowCount) return false;
      const result = await db.query(
        `UPDATE text_tracks SET status='ready',output_prefix=$4,source_url=NULL,source_text=NULL,error_code=NULL,
        audio_channels=$5,duration=$6,output_files=$7,source_key=$8,source_track_id=NULL
        WHERE id=$1 AND generation=$2 AND processing_token=$3 AND status='preparing'`,
        [
          id,
          generation,
          token,
          prefix,
          audioMetadata?.channels ?? null,
          audioMetadata?.duration ?? null,
          JSON.stringify(audioMetadata?.files ?? []),
          audioMetadata?.sourceKey ?? track.source_key ?? null,
        ],
      );
      if (!result.rowCount) return false;
      if (audioMetadata)
        await measureAuxiliaryIngest(
          db,
          id,
          generation,
          audioMetadata.sourceDuration,
        );
      await publishTextInputFile(db, asset.id, id, inputFile);
      await trackEvent(db, id, "video.asset.track.ready");
      return true;
    });
  } catch (error) {
    const derivedQuota = isDerivedStorageLimit(error);
    if (derivedQuota) writesConfirmed = acknowledged;
    const terminal =
      derivedQuota ||
      error instanceof InvalidCaptions ||
      error instanceof InvalidMediaError ||
      (error instanceof SourceError && error.permanent) ||
      job.retryCount >= job.retryLimit;
    if (terminal)
      await transaction(async (db) => {
        const parent = await db.query(
          "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
          [asset.id, asset.generation],
        );
        if (!parent.rowCount) return;
        const status = "errored";
        const result = await db.query(
          "UPDATE text_tracks SET status=$4,error_code=$5,source_url=NULL WHERE id=$1 AND generation=$2 AND processing_token=$3 AND status='preparing'",
          [
            id,
            generation,
            token,
            status,
            derivedQuota
              ? "ENVIRONMENT_DERIVED_LIMIT"
              : error instanceof InvalidMediaError
                ? "INVALID_AUDIO"
                : error instanceof InvalidCaptions
                  ? error.message
                  : error instanceof SourceError
                    ? error.code
                    : "TRACK_PROCESSING_FAILED",
          ],
        );
        if (result.rowCount)
          await trackEvent(db, id, `video.asset.track.${status}`);
      });
    else {
      const live = await pool.query(
        "SELECT r.id FROM text_tracks r JOIN assets a ON a.id=r.asset_id WHERE r.id=$1 AND r.generation=$2 AND r.processing_token=$3 AND r.status='preparing' AND a.status='ready' AND a.generation=$4",
        [id, generation, token, asset.generation],
      );
      if (live.rowCount) throw error;
    }
  } finally {
    clearInterval(heartbeat);
    job.signal?.removeEventListener("abort", cancel);
    trackControllers.delete(controller);
    try {
      await pool.query(
        `UPDATE track_attempts SET next_cleanup_at=now()+interval '5 minutes',
         writer_finished_at=CASE WHEN $2 THEN COALESCE(writer_finished_at,clock_timestamp()) ELSE writer_finished_at END WHERE token=$1`,
        [token, writesConfirmed],
      );
      if (!published) {
        const authoritative = await pool.query(
          "SELECT output_prefix,source_key FROM text_tracks WHERE id=$1 FOR UPDATE",
          [id],
        );
        published = authoritative.rows[0]?.output_prefix === prefix;
        retainedSource =
          authoritative.rows[0]?.source_key?.startsWith(prefix + "/") === true;
      }
      if (!published && !retainedSource) await deletePrefix(prefix + "/");
      // Unknown writers retain durable protection against a late remote PUT.
      // Confirmed writers still require a later sweep before history can expire.
    } finally {
      await pool.query(
        "UPDATE text_tracks SET processing_token=NULL,processing_started_at=NULL WHERE id=$1 AND processing_token=$2",
        [id, token],
      );
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
}
export async function processTrackCleanup(job: JobWithMetadata<TrackJob>) {
  const { trackId: id, generation } = job.data;
  const row = (
    await pool.query(
      "SELECT *,processing_started_at>now()-interval '5 minutes' AS lease_active FROM text_tracks WHERE id=$1",
      [id],
    )
  ).rows[0];
  if (!row || row.status !== "deleting" || row.generation !== generation)
    return;
  if (row.processing_token && row.lease_active)
    throw new Error("Text track cancellation is still completing");
  const dependents = await pool.query(
    "SELECT 1 FROM text_tracks t JOIN assets a ON a.id=t.asset_id WHERE t.source_track_id=$1 AND t.status='preparing' AND a.status IN ('processing','ready') LIMIT 1",
    [id],
  );
  if (dependents.rowCount)
    throw new Error("Audio source materialization is still completing");
  await abortTrackMultipart(id);
  await deletePrefix(`assets/${row.asset_id}/tracks/${id}/`);
  await pool.query(
    "UPDATE text_tracks SET status='deleted',output_prefix=NULL,source_key=NULL,source_track_id=NULL,output_files='[]',processing_token=NULL,processing_started_at=NULL WHERE id=$1 AND generation=$2 AND status='deleting'",
    [id, generation],
  );
}
