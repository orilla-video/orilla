import type { UsageDatabase } from "./usage.js";
/** Caller owns the verified source acceptance transaction and current asset lease/lock. */
export async function recordPrimaryIngest(
  db: UsageDatabase,
  assetId: string,
  generation: number,
  kind: "upload" | "url_import",
  acceptedBytes?: number,
): Promise<boolean> {
  if (
    acceptedBytes !== undefined &&
    (!Number.isSafeInteger(acceptedBytes) || acceptedBytes < 1)
  )
    throw new RangeError("Invalid accepted source bytes.");
  const result = await db.query(
    `INSERT INTO video_ingest_receipts(asset_id,tenant_id,generation,kind,title,accepted_at,accepted_bytes)
 SELECT a.id,a.tenant_id,a.generation,$3,a.title,a.source_ingested_at,COALESCE($4::bigint,a.source_size) FROM assets a
 WHERE a.id=$1 AND a.generation=$2 AND a.status='processing' AND a.source_ingested_at IS NOT NULL
 AND a.source_ingested_at>=clock_timestamp()-interval '90 days' AND a.source_url IS NULL AND a.source_asset_id IS NULL AND a.clip_spec IS NULL
 ON CONFLICT(asset_id) DO NOTHING RETURNING asset_id`,
    [assetId, generation, kind, acceptedBytes ?? null],
  );
  return result.rowCount === 1;
}
/** Called only after winning ready publication, using the encoder's original source probe duration. */
export async function measurePrimaryIngest(
  db: UsageDatabase,
  assetId: string,
  generation: number,
  durationSeconds: number,
): Promise<boolean> {
  const ms = Math.max(1, Math.round(durationSeconds * 1000));
  if (
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    !Number.isSafeInteger(ms)
  )
    throw new RangeError("Invalid primary source duration.");
  const result = await db.query(
    `UPDATE video_ingest_receipts r SET duration_ms=$3,duration_measured_at=clock_timestamp()
 FROM assets a WHERE a.id=$1 AND a.generation=$2 AND a.status='ready' AND r.asset_id=a.id AND r.tenant_id=a.tenant_id
 AND r.accepted_at=a.source_ingested_at AND r.duration_ms IS NULL RETURNING r.asset_id`,
    [assetId, generation, ms],
  );
  return result.rowCount === 1;
}
export async function prunePrimaryIngest(db: UsageDatabase): Promise<number> {
  const result = await db.query(`DELETE FROM video_ingest_receipts r USING (
 SELECT asset_id FROM video_ingest_receipts WHERE accepted_at<now()-interval '90 days'
 ORDER BY accepted_at,asset_id LIMIT 1000 FOR UPDATE SKIP LOCKED) expired WHERE r.asset_id=expired.asset_id`);
  return result.rowCount ?? 0;
}
