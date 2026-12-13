import type { PoolClient } from "pg";
import type { SubviewProjection } from "../../../../../packages/data/src/subviews.js";

/** Caller holds the view lock and commits this with all other projections. */
export async function storeSubviews(
  db: PoolClient,
  viewId: string,
  projection: SubviewProjection,
) {
  const { segments, ...summary } = projection;
  const rows = segments.map((s) => ({
    subview_type: s.type,
    from_sequence: s.fromSequence,
    to_sequence: s.toSequence,
    start_ms: s.startedAt,
    end_ms: s.endedAt,
    playing_ms: s.playingTimeMs,
    attrs: s.attributes,
    attribution: s.attribution,
  }));
  await db.query(
    `WITH incoming AS MATERIALIZED (
   SELECT * FROM jsonb_to_recordset($2::jsonb) AS p(subview_type text,from_sequence integer,to_sequence integer,start_ms double precision,end_ms double precision,playing_ms double precision,attrs jsonb,attribution text)
 ), published AS (
   INSERT INTO data_subviews AS existing(view_id,tenant_id,subview_type,from_sequence,to_sequence,start_ms,end_ms,playing_ms,attrs,attribution)
   SELECT v.id,v.tenant_id,p.subview_type,p.from_sequence,p.to_sequence,p.start_ms,p.end_ms,p.playing_ms,p.attrs,p.attribution
   FROM incoming p CROSS JOIN data_views v WHERE v.id=$1
   ON CONFLICT(view_id,subview_type,to_sequence) DO UPDATE SET from_sequence=excluded.from_sequence,start_ms=excluded.start_ms,end_ms=excluded.end_ms,playing_ms=excluded.playing_ms,attrs=excluded.attrs,attribution=excluded.attribution
   WHERE (existing.from_sequence,existing.start_ms,existing.end_ms,existing.playing_ms,existing.attrs,existing.attribution)
    IS DISTINCT FROM (excluded.from_sequence,excluded.start_ms,excluded.end_ms,excluded.playing_ms,excluded.attrs,excluded.attribution)
   RETURNING view_id
 ) DELETE FROM data_subviews s WHERE s.view_id=$1 AND NOT EXISTS(
   SELECT 1 FROM incoming p WHERE p.subview_type=s.subview_type AND p.to_sequence=s.to_sequence
 )`,
    [viewId, JSON.stringify(rows)],
  );
  return { ...summary, segmentCount: segments.length };
}
