import { GetObjectCommand } from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";
import {
  pool,
  transaction,
} from "../../../../packages/core/infrastructure/db.js";
import { s3 } from "../../../../packages/core/infrastructure/storage.js";
import { config } from "../../../../packages/core/infrastructure/config.js";
import type { Asset } from "../../../../packages/core/types.js";
import type { DeliveryTier } from "../../../../packages/core/usage/usage.js";
import {
  deliveryPlaylist,
  deliveryResolution,
  type DeliveryCatalogEntry,
} from "../../../../packages/core/usage/usage-catalog.js";

/** Bound metadata work inside the existing scan deadline; immutable known keys survive read failures. */
export async function refreshDeliveryCatalog(
  asset: Asset,
  signal: AbortSignal,
  token: string,
) {
  const extra = await pool.query(
    `SELECT output_prefix AS prefix,output_files AS files,'audio-only' AS hint FROM text_tracks
  WHERE asset_id=$1 AND track_type='audio' AND status='ready' UNION ALL
  SELECT output_prefix,output_files,NULL FROM audio_presentations WHERE asset_id=$1 AND asset_generation=$2 AND status='ready'`,
    [asset.id, asset.generation],
  );
  const sources = [
    { prefix: asset.output_prefix, files: asset.output_files, hint: null },
    ...extra.rows,
  ] as Array<{
    prefix: string | null;
    files: string[];
    hint: DeliveryTier | null;
  }>;
  const live = new Set<string>(),
    playlists: Array<{ key: string; tier: DeliveryTier | null }> = [];
  for (const source of sources) {
    if (!source.prefix || !Array.isArray(source.files)) continue;
    for (const file of source.files) {
      if (
        typeof file !== "string" ||
        file.split("/").some((part) => !part || part === "." || part === "..")
      )
        continue;
      const key = source.prefix + "/" + file;
      if (Buffer.byteLength(key) > 2048) continue;
      if (file.endsWith(".m4s")) live.add(key);
      if (live.size > 50000) throw new Error("Catalog key limit.");
      if (!file.endsWith(".m3u8")) continue;
      const folder = file.split("/")[0],
        variant = asset.variants.find((value) => value.name === folder);
      const tier =
        source.hint ??
        (folder === "audio" || asset.media_type === "audio"
          ? "audio-only"
          : variant
            ? deliveryResolution(variant.width, variant.height)
            : null);
      playlists.push({ key, tier });
    }
  }
  const entries = new Map<string, DeliveryCatalogEntry>();
  let readBytes = 0,
    readFiles = 0;
  for (const playlist of playlists) {
    if (++readFiles > 64 || readBytes >= 8 * 1024 * 1024) break;
    signal.throwIfAborted();
    let body: Readable | undefined;
    try {
      const object = await s3.send(
        new GetObjectCommand({ Bucket: config.bucket, Key: playlist.key }),
        { abortSignal: signal },
      );
      body = object.Body as Readable;
      if ((object.ContentLength ?? 0) > 1024 * 1024) {
        body.destroy();
        continue;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of body) {
        const bytes = Buffer.from(chunk);
        length += bytes.length;
        readBytes += bytes.length;
        if (length > 1024 * 1024 || readBytes > 8 * 1024 * 1024)
          throw new Error("Catalog byte limit.");
        chunks.push(bytes);
      }
      for (const entry of deliveryPlaylist(
        playlist.key,
        Buffer.concat(chunks).toString("utf8"),
        playlist.tier,
      ))
        if (live.has(entry.objectKey)) entries.set(entry.objectKey, entry);
    } catch {
      body?.destroy();
    }
  }
  signal.throwIfAborted();
  return transaction(async (db) => {
    await db.query("SET LOCAL statement_timeout='5000ms'");
    const locked = await db.query(
      "SELECT 1 FROM assets WHERE id=$1 AND tenant_id=$2 AND generation=$3 AND status='ready' FOR SHARE",
      [asset.id, asset.tenant_id, asset.generation],
    );
    if (!locked.rowCount) return false;
    const claim = await db.query(
      "SELECT 1 FROM video_storage_usage WHERE asset_id=$1 AND generation=$2 AND processing_token=$3 FOR UPDATE",
      [asset.id, asset.generation, token],
    );
    if (!claim.rowCount) return false;
    await db.query(
      `DELETE FROM video_delivery_catalog c WHERE asset_id=$1 AND (generation<>$2 OR NOT EXISTS(
   SELECT 1 FROM unnest($3::text[]) AS live(key) WHERE live.key=c.object_key))`,
      [asset.id, asset.generation, [...live]],
    );
    if (entries.size)
      await db.query(
        `INSERT INTO video_delivery_catalog(asset_id,tenant_id,generation,object_key,media_duration_ms,resolution_tier)
   SELECT $1,$2,$3,object_key,duration_ms,tier FROM jsonb_to_recordset($4::jsonb) AS value(object_key text,duration_ms int,tier text)
   ON CONFLICT(asset_id,generation,object_key) DO UPDATE SET media_duration_ms=EXCLUDED.media_duration_ms,resolution_tier=EXCLUDED.resolution_tier`,
        [
          asset.id,
          asset.tenant_id,
          asset.generation,
          JSON.stringify(
            [...entries.values()].map((entry) => ({
              object_key: entry.objectKey,
              duration_ms: entry.durationMs,
              tier: entry.tier,
            })),
          ),
        ],
      );
    return true;
  });
}
