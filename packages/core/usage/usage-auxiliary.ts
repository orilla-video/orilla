import type { UsageDatabase } from "./usage.js";
/** Caller owns current parent/track locks and verified raw source acceptance. */
export async function recordAuxiliaryIngest(
  db: UsageDatabase,
  trackId: string,
  generation: number,
): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO track_ingest_receipts(track_id,asset_id,tenant_id,generation,track_type,kind,title,accepted_at,accepted_bytes)
 SELECT t.id,a.id,a.tenant_id,t.generation,t.track_type,t.source_kind,a.title,t.source_ingested_at,t.source_size
 FROM text_tracks t JOIN assets a ON a.id=t.asset_id
 WHERE t.id=$1 AND t.generation=$2 AND t.status='preparing' AND a.status='ready'
 AND t.is_internal_source=false AND t.source_track_id IS NULL AND t.source_text IS NULL
 AND t.source_key IS NOT NULL AND t.source_url IS NULL AND t.source_kind IS NOT NULL
 AND t.source_ingested_at>=clock_timestamp()-interval '90 days'
 ON CONFLICT(track_id) DO NOTHING RETURNING track_id`,
    [trackId, generation],
  );
  return r.rowCount === 1;
}
/** Source duration, never the owning video's padded/trimmed timeline. */
export async function measureAuxiliaryIngest(
  db: UsageDatabase,
  trackId: string,
  generation: number,
  durationSeconds: number,
): Promise<boolean> {
  const ms = Math.max(1, Math.round(durationSeconds * 1000));
  if (
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    !Number.isSafeInteger(ms)
  )
    throw new RangeError("Invalid auxiliary source duration.");
  const r = await db.query(
    `UPDATE track_ingest_receipts r SET duration_ms=$3,duration_measured_at=clock_timestamp()
 FROM text_tracks t JOIN assets a ON a.id=t.asset_id
 WHERE t.id=$1 AND t.generation=$2 AND t.status='ready' AND a.status='ready'
 AND r.track_id=t.id AND r.tenant_id=a.tenant_id AND r.asset_id=a.id AND r.track_type='audio'
 AND r.accepted_at=t.source_ingested_at AND r.duration_ms IS NULL RETURNING r.track_id`,
    [trackId, generation, ms],
  );
  return r.rowCount === 1;
}
export async function pruneAuxiliaryIngest(db: UsageDatabase): Promise<number> {
  const r = await db.query(`DELETE FROM track_ingest_receipts r USING (
 SELECT track_id FROM track_ingest_receipts WHERE accepted_at<now()-interval '90 days'
 ORDER BY accepted_at,track_id LIMIT 1000 FOR UPDATE SKIP LOCKED) old WHERE r.track_id=old.track_id`);
  return r.rowCount ?? 0;
}
