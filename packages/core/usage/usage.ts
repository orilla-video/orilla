import { randomUUID } from "node:crypto";
import type { QueryResult, QueryResultRow } from "pg";
import { config } from "../infrastructure/config.js";
import { createUsageWriter } from "./usage-writer.js";
import type { DeliveryObservation } from "./delivery-meter.js";

export interface UsageDatabase {
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<Row>>;
}
const writer = createUsageWriter(config.databaseUrl);
export const stopDeliveryReceipts = writer.stop;
export type DeliveryKind =
  | "segment"
  | "init"
  | "manifest"
  | "download"
  | "master"
  | "image"
  | "text";
export type DeliveryTier = "audio-only" | "720p" | "1080p" | "1440p" | "2160p";
export interface DeliveryMeasurement {
  kind: DeliveryKind;
  expectedBytes: number;
  durationMs: number | null;
  tier: DeliveryTier | null;
  objectKey?: string;
  partial?: boolean;
}

/** Persist before sending any bytes; the same SELECT fences tenant, generation and lifecycle. */
export async function beginDeliveryReceipt(
  identity: { tenantId: string; assetId: string; generation: number },
  measurement: DeliveryMeasurement,
  database: UsageDatabase = writer.database,
): Promise<string | null> {
  if (
    !Number.isSafeInteger(measurement.expectedBytes) ||
    measurement.expectedBytes < 0
  )
    throw new RangeError("Invalid delivery response length.");
  const id = randomUUID();
  const result = await database.query(
    `INSERT INTO video_delivery_receipts(id,tenant_id,asset_id,generation,kind,asset_snapshot,expected_bytes,media_duration_ms,resolution_tier)
     SELECT $1,a.tenant_id,a.id,a.generation,$5,
       jsonb_build_object('title',a.title,'created_at',a.created_at,'duration',a.duration,'passthrough',a.compat_settings->>'passthrough',
        'resolution_tier',CASE WHEN geometry.audio_only THEN 'audio-only' WHEN geometry.pixels IS NULL THEN NULL
         WHEN geometry.pixels<=921600 THEN '720p' WHEN geometry.pixels<=2073600 THEN '1080p' WHEN geometry.pixels<=4194304 THEN '1440p' ELSE '2160p' END),
       $6,CASE WHEN NOT $10::boolean THEN COALESCE($7::int,c.media_duration_ms) END,COALESCE($8,c.resolution_tier)
     FROM assets a LEFT JOIN video_delivery_catalog c ON c.asset_id=a.id AND c.tenant_id=a.tenant_id AND c.generation=a.generation AND c.object_key=$9
     LEFT JOIN LATERAL (SELECT max((v->>'width')::numeric*(v->>'height')::numeric) AS pixels,
       bool_and((v->>'width')::numeric=0 AND (v->>'height')::numeric=0) AS audio_only FROM jsonb_array_elements(a.variants) v
       WHERE jsonb_typeof(v->'width')='number' AND jsonb_typeof(v->'height')='number') geometry ON true
     WHERE a.id=$2 AND a.tenant_id=$3 AND a.generation=$4 AND a.status='ready'
     RETURNING id`,
    [
      id,
      identity.assetId,
      identity.tenantId,
      identity.generation,
      measurement.kind,
      measurement.expectedBytes,
      measurement.durationMs,
      measurement.tier,
      measurement.objectKey ?? null,
      measurement.partial ?? false,
    ],
  );
  return result.rows[0]?.id ?? null;
}

/** A repeated completion or later socket-close observation cannot change a finalized receipt. */
export async function finishDeliveryReceipt(
  id: string,
  observation: DeliveryObservation,
  database: UsageDatabase = writer.database,
): Promise<boolean> {
  const result = await database.query(
    `UPDATE video_delivery_receipts SET outcome=$3,observed_bytes=$4,confirmed_bytes=$5,reason=$6,finished_at=clock_timestamp()
     WHERE id=$1 AND outcome='pending' AND expected_bytes=$2 RETURNING id`,
    [
      id,
      observation.expectedBytes,
      observation.outcome,
      observation.observedBytes,
      observation.confirmedBytes,
      observation.reason,
    ],
  );
  return result.rowCount === 1;
}

/** Ninety-day query retention; maintenance deletes at most1000 unlocked expired rows per pass. */
export async function pruneDeliveryReceipts(
  database: UsageDatabase,
): Promise<number> {
  const result =
    await database.query(`DELETE FROM video_delivery_receipts r USING (
  SELECT id FROM video_delivery_receipts WHERE started_at<now()-interval '90 days'
  ORDER BY started_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED) expired WHERE r.id=expired.id`);
  return result.rowCount ?? 0;
}

/** Remove an authorization rejection before media starts; a lost delete stays visibly pending. */
export async function discardDeliveryReceipt(
  id: string,
  database: UsageDatabase = writer.database,
) {
  return database.query(
    "DELETE FROM video_delivery_receipts WHERE id=$1 AND outcome='pending'",
    [id],
  );
}
