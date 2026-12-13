import { randomUUID } from "node:crypto";
import { isDerivedStorageLimit } from "../../../../packages/core/infrastructure/storage-write-intents.js";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  pool,
  transaction,
} from "../../../../packages/core/infrastructure/db.js";
import {
  downloadObject,
  uploadFile,
  deletePrefix,
} from "../../../../packages/core/infrastructure/storage.js";
import type { Asset } from "../../../../packages/core/types.js";
import { splitAudioPresentation } from "../../../../packages/media/audio/audio-presentation.js";
/** An asset owns this presentation independently of all of its additional tracks. */
export async function ensureAudioPresentation(
  asset: Asset,
  signal: AbortSignal,
) {
  const token = randomUUID();
  let claimed: { prefix: string } | undefined | null;
  for (;;) {
    signal.throwIfAborted();
    claimed = await transaction(async (db) => {
      if (
        !(
          await db.query(
            "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
            [asset.id, asset.generation],
          )
        ).rowCount
      )
        throw new Error("Asset presentation cancelled.");
      await db.query(
        "INSERT INTO audio_presentations(asset_id,asset_generation) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [asset.id, asset.generation],
      );
      const current = (
        await db.query(
          "SELECT * FROM audio_presentations WHERE asset_id=$1 FOR UPDATE",
          [asset.id],
        )
      ).rows[0];
      if (
        current.status === "ready" &&
        current.asset_generation === asset.generation
      )
        return;
      const claim = await db.query(
        `UPDATE audio_presentations SET asset_generation=$2,status='preparing',processing_token=$3,processing_started_at=now()
      WHERE asset_id=$1 AND (processing_token IS NULL OR processing_started_at<now()-interval '5 minutes') RETURNING asset_id`,
        [asset.id, asset.generation, token],
      );
      if (!claim.rowCount) return null;
      const prefix = `assets/${asset.id}/audio-presentations/${asset.generation}/${token}`;
      await db.query(
        "INSERT INTO audio_presentation_attempts(token,asset_id,output_prefix,asset_generation) VALUES($1,$2,$3,$4)",
        [token, asset.id, prefix, asset.generation],
      );
      return { prefix };
    });
    if (claimed !== null) break;
    // Another language job owns this shared work. Wait without spending that
    // track's retry budget; each iteration revalidates the parent's generation.
    await delay(1000, undefined, { signal });
  }
  if (!claimed) return;
  const { prefix } = claimed;
  const controller = new AbortController(),
    cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  let directory: string | undefined,
    published = false,
    writesConfirmed = false,
    acknowledged = true,
    busy = false;
  const heartbeat = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await pool.query(
        `UPDATE audio_presentations p SET processing_started_at=now() WHERE asset_id=$1 AND processing_token=$2 AND status='preparing'
      AND EXISTS(SELECT 1 FROM assets a WHERE a.id=p.asset_id AND a.generation=$3 AND a.status='ready')`,
        [asset.id, token, asset.generation],
      );
      if (!r.rowCount) cancel();
    } catch {
      cancel();
    } finally {
      busy = false;
    }
  }, 2000);
  try {
    controller.signal.throwIfAborted();
    directory = await mkdtemp(join(tmpdir(), "audio-presentation-"));
    const input = join(directory, "input"),
      output = join(directory, "output");
    const names = new Set(asset.variants.map((v) => v.name));
    for (const file of asset.output_files) {
      const match =
        /^([-A-Za-z0-9_]+)\/(index\.m3u8|init\.mp4|segment-\d+\.m4s)$/.exec(
          file,
        );
      if (!match || !names.has(match[1])) continue;
      const path = join(input, file);
      await mkdir(dirname(path), { recursive: true });
      await downloadObject(
        `${asset.output_prefix}/${file}`,
        path,
        controller.signal,
      );
    }
    const files = await splitAudioPresentation(
      input,
      asset.variants,
      output,
      controller.signal,
    );
    for (const file of files) {
      const confirmed = await uploadFile(
        `${prefix}/${file}`,
        join(output, file),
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
            [asset.id, asset.generation],
          )
        ).rowCount
      )
        return false;
      return Boolean(
        (
          await db.query(
            "UPDATE audio_presentations SET status='ready',output_prefix=$3,output_files=$4 WHERE asset_id=$1 AND processing_token=$2 AND status='preparing'",
            [asset.id, token, prefix, JSON.stringify(files)],
          )
        ).rowCount,
      );
    });
    if (!published) throw new Error("Asset presentation cancelled.");
  } catch (error) {
    if (isDerivedStorageLimit(error)) writesConfirmed = acknowledged;
    throw error;
  } finally {
    clearInterval(heartbeat);
    signal.removeEventListener("abort", cancel);
    try {
      await pool.query(
        `UPDATE audio_presentation_attempts SET next_cleanup_at=now()+interval '5 minutes',
         writer_finished_at=CASE WHEN $2 THEN COALESCE(writer_finished_at,clock_timestamp()) ELSE writer_finished_at END WHERE token=$1`,
        [token, writesConfirmed],
      );
      // A lost COMMIT acknowledgement must not retire a published presentation.
      if (!published)
        published =
          (
            await pool.query(
              "SELECT output_prefix FROM audio_presentations WHERE asset_id=$1",
              [asset.id],
            )
          ).rows[0]?.output_prefix === prefix;
      if (!published) await deletePrefix(prefix + "/");
    } finally {
      await pool.query(
        "UPDATE audio_presentations SET processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1 AND processing_token=$2",
        [asset.id, token],
      );
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
}
