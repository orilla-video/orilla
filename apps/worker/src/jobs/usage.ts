import { randomUUID } from "node:crypto";
import { pool } from "../../../../packages/core/infrastructure/db.js";
import type { Asset } from "../../../../packages/core/types.js";
import {
  scanUsageStorage,
  type StorageScan,
} from "../../../../packages/core/usage/usage-storage.js";
import { refreshDeliveryCatalog } from "./usage-catalog.js";
import {
  beginDerivedBaseline,
  publishDerivedBaseline,
} from "../../../../packages/core/usage/derived-baseline.js";

export interface UsageScanJob {
  assetId: string;
  generation: number;
}
export const usageScanControllers = new Set<AbortController>();
export async function processUsageScan(
  job: UsageScanJob,
  scan = scanUsageStorage,
  signal?: AbortSignal,
): Promise<boolean> {
  const token = randomUUID();
  const asset = (
    await pool.query<Asset>(
      `UPDATE video_storage_usage v SET status='scanning',processing_token=$3,processing_started_at=now()
  FROM assets a WHERE v.asset_id=$1 AND v.generation=$2 AND a.id=v.asset_id AND a.generation=$2
  AND v.next_scan_at<=now() AND (v.processing_token IS NULL OR v.processing_started_at<now()-interval '90 seconds') RETURNING a.*`,
      [job.assetId, job.generation, token],
    )
  ).rows[0];
  if (!asset) return false;
  const controller = new AbortController();
  usageScanControllers.add(controller);
  const deadline = setTimeout(() => controller.abort(), 60000);
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  let result: StorageScan;
  try {
    const canonical = `assets/${asset.id}/`;
    const extra = await pool.query(
      `SELECT p FROM (
   SELECT output_prefix AS p FROM text_tracks WHERE asset_id=$1 UNION
   SELECT output_prefix FROM static_renditions WHERE asset_id=$1 UNION
   SELECT output_prefix FROM master_exports WHERE asset_id=$1 UNION
   SELECT output_prefix FROM legacy_mp4_exports WHERE asset_id=$1 UNION
   SELECT output_prefix FROM image_cache WHERE asset_id=$1 UNION
   SELECT output_prefix FROM audio_presentations WHERE asset_id=$1
  ) roots WHERE p IS NOT NULL AND left(p,length($2))<>$2 LIMIT 101`,
      [asset.id, canonical],
    );
    const prefixes = [
      canonical,
      ...extra.rows.map((row) => String(row.p).replace(/\/$/, "") + "/"),
    ];
    if (asset.output_prefix && !asset.output_prefix.startsWith(canonical))
      prefixes.push(asset.output_prefix.replace(/\/$/, "") + "/");
    const baseline = await beginDerivedBaseline(asset, token, prefixes).catch(
      () => undefined,
    );
    result = await scan(prefixes, asset.source_key ? [asset.source_key] : [], {
      signal: controller.signal,
      captureObjects: Boolean(baseline),
    });
    if (result.status === "complete")
      await publishDerivedBaseline(
        baseline,
        result.objects,
        controller.signal,
      ).catch(() => false);
    if (result.status === "complete")
      await refreshDeliveryCatalog(asset, controller.signal, token).catch(
        () => {},
      );
  } catch {
    const at = new Date().toISOString();
    result = {
      status: "error",
      bytes: null,
      observedBytes: "0",
      objectCount: 0,
      pages: 0,
      startedAt: at,
      finishedAt: at,
      error: "storage_unavailable",
    };
  } finally {
    clearTimeout(deadline);
    usageScanControllers.delete(controller);
    signal?.removeEventListener("abort", abort);
  }
  const published = await pool.query(
    `UPDATE video_storage_usage v SET status=$4,error_code=$5,attempt_finished_at=$6,
  bytes=CASE WHEN $4='complete' THEN $7::numeric ELSE bytes END,
  object_count=CASE WHEN $4='complete' THEN $8::int ELSE object_count END,
  measured_generation=CASE WHEN $4='complete' THEN $2::int ELSE measured_generation END,
  measured_started_at=CASE WHEN $4='complete' THEN $9::timestamptz ELSE measured_started_at END,
  measured_finished_at=CASE WHEN $4='complete' THEN $6::timestamptz ELSE measured_finished_at END,
  processing_token=NULL,processing_started_at=NULL,queued_at=NULL,
  next_scan_at=now()+CASE WHEN $4='complete' THEN interval '15 minutes' ELSE interval '5 minutes' END
  WHERE asset_id=$1 AND generation=$2 AND processing_token=$3 AND EXISTS(SELECT 1 FROM assets a WHERE a.id=v.asset_id AND a.generation=$2)`,
    [
      asset.id,
      job.generation,
      token,
      result.status,
      result.error,
      result.finishedAt,
      result.bytes,
      result.objectCount,
      result.startedAt,
    ],
  );
  if (!published.rowCount)
    await pool.query(
      "UPDATE video_storage_usage SET status='pending',processing_token=NULL,processing_started_at=NULL,queued_at=NULL,next_scan_at=now() WHERE asset_id=$1 AND processing_token=$2",
      [asset.id, token],
    );
  return published.rowCount === 1;
}
