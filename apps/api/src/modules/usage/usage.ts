import type { FastifyInstance } from "fastify";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";
import type { UsageResponse } from "../../../../../packages/sdk/src/usage.js";
import { encodeUsageCSV, USAGE_CSV_MAX_ASSETS } from "./usage-csv.js";

export function usageParameters(url: string, exportCSV = false) {
  const q = new URL(url, "http://usage.local").searchParams;
  for (const key of q.keys())
    if (
      !(
        exportCSV
          ? ["asset_id", "timeframe[]", "schema"]
          : ["page", "limit", "asset_id", "timeframe[]"]
      ).includes(key) ||
      (key !== "timeframe[]" && q.getAll(key).length !== 1)
    )
      throw apiError(400, "invalid_parameters", "Invalid usage query.");
  const integer = (key: string, fallback: number, max: number) => {
    const value = q.get(key);
    if (value !== null && !/^\d+$/.test(value))
      throw apiError(400, "invalid_parameters", "Invalid pagination.");
    const n = value === null ? fallback : Number(value);
    if (!Number.isInteger(n) || n < 1 || n > max)
      throw apiError(400, "invalid_parameters", "Invalid pagination.");
    return n;
  };
  const page = integer("page", 1, 1000000),
    limit = integer("limit", 25, 100),
    asset = q.get("asset_id");
  if (
    asset !== null &&
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(asset)
  )
    throw apiError(400, "invalid_parameters", "Invalid asset ID.");
  const values = q.getAll("timeframe[]"),
    now = Date.now() / 1000;
  let start: number,
    end = now;
  if (!values.length) start = now - 86400;
  else if (values.length === 1) {
    const relative = /^(\d+):(hours|days)$/.exec(values[0]);
    if (!relative)
      throw apiError(400, "invalid_parameters", "Invalid timeframe.");
    start =
      now - Number(relative[1]) * (relative[2] === "hours" ? 3600 : 86400);
  } else if (
    values.length === 2 &&
    values.every((v) => /^\d+(?:\.\d+)?$/.test(v))
  ) {
    start = Number(values[0]);
    end = Number(values[1]);
  } else throw apiError(400, "invalid_parameters", "Invalid timeframe.");
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < now - 90 * 86400 ||
    end > now + 300 ||
    end <= start ||
    end - start > 90 * 86400
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Usage timeframe must be within the last90days and end no later than five minutes ahead.",
    );
  const schema = q.get("schema") ?? "v1";
  if (schema !== "v1" && schema !== "v2" && schema !== "v3")
    throw apiError(400, "invalid_parameters", "Unknown usage CSV schema.");
  return {
    page,
    limit,
    asset,
    start,
    end,
    schema: schema as "v1" | "v2" | "v3",
  };
}

export const usageQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    page: { type: "integer", minimum: 1, maximum: 1000000, default: 1 },
    limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
    asset_id: { type: "string", format: "uuid" },
    "timeframe[]": {
      anyOf: [
        { type: "string", maxLength: 64 },
        {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: { type: "string", maxLength: 64 },
        },
      ],
      description:
        "Relative hours/days or two Unix-second timestamps, within the last90days.",
    },
  },
};

export const usageExportQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    asset_id: usageQuerySchema.properties.asset_id,
    "timeframe[]": usageQuerySchema.properties["timeframe[]"],
    schema: {
      type: "string",
      enum: ["v1", "v2", "v3"],
      description:
        "Defaultv1 preserves28columns; opt-inv2 adds primary ingest; v3 includes auxiliary sources.",
    },
  },
};

export async function readUsage(
  tenantId: string,
  q: ReturnType<typeof usageParameters>,
  options: { export?: boolean } = {},
): Promise<UsageResponse> {
  const values = [
      tenantId,
      new Date(q.start * 1000),
      new Date(q.end * 1000),
      q.asset,
    ],
    page = options.export ? 1 : q.page,
    limit = options.export ? USAGE_CSV_MAX_ASSETS + 1 : q.limit;
  try {
    return await transaction(async (db) => {
      await db.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      await db.query("SET LOCAL statement_timeout='5000ms'");
      const budget = await db.query(
        `SELECT
    (SELECT count(*)::int FROM (SELECT 1 FROM video_delivery_receipts WHERE tenant_id=$1 AND started_at>=$2 AND started_at<$3 AND ($4::uuid IS NULL OR asset_id=$4) LIMIT 1000001) d) AS receipts,
    (SELECT count(*)::int FROM (SELECT 1 FROM video_ingest_receipts WHERE tenant_id=$1 AND accepted_at>=$2 AND accepted_at<$3 AND ($4::uuid IS NULL OR asset_id=$4) LIMIT 1000001) i) AS ingests,
    (SELECT count(*)::int FROM (SELECT 1 FROM track_ingest_receipts WHERE tenant_id=$1 AND accepted_at>=$2 AND accepted_at<$3 AND ($4::uuid IS NULL OR asset_id=$4) LIMIT 1000001) ai) AS auxiliaries,
    (SELECT count(*)::int FROM (SELECT 1 FROM text_tracks t JOIN assets a ON a.id=t.asset_id WHERE a.tenant_id=$1 AND a.status NOT IN ('deleting','deleted') AND t.status NOT IN ('deleting','deleted') AND ($4::uuid IS NULL OR a.id=$4) LIMIT 1000001) tr) AS tracks,
    (SELECT count(*)::int FROM (SELECT 1 FROM video_storage_usage WHERE tenant_id=$1 AND ($4::uuid IS NULL OR asset_id=$4) LIMIT 100001) s) AS assets`,
        values,
      );
      if (
        budget.rows[0].receipts > 1000000 ||
        budget.rows[0].ingests > 1000000 ||
        budget.rows[0].auxiliaries > 1000000 ||
        budget.rows[0].tracks > 1000000 ||
        budget.rows[0].assets > (options.export ? USAGE_CSV_MAX_ASSETS : 100000)
      )
        throw apiError(
          413,
          "usage_query_limit",
          "Reduce the usage period or select one asset.",
        );
      const result = await db.query(
        `WITH delivery AS MATERIALIZED (
    SELECT asset_id,COALESCE(sum(confirmed_bytes) FILTER(WHERE outcome='complete'),0)::text AS confirmed_bytes,
     count(*) FILTER(WHERE outcome='complete')::int AS completed_requests,
     count(*) FILTER(WHERE outcome='incomplete')::int AS incomplete_requests,
     count(*) FILTER(WHERE outcome='pending')::int AS pending_requests,
     (sum(media_duration_ms) FILTER(WHERE outcome='complete' AND kind IN ('segment','download','master')))::text AS known_duration_ms,
     count(*) FILTER(WHERE outcome='complete' AND kind IN ('segment','download','master') AND media_duration_ms IS NULL)::int AS unknown_duration_requests
    FROM video_delivery_receipts WHERE tenant_id=$1 AND started_at>=$2 AND started_at<$3 AND ($4::uuid IS NULL OR asset_id=$4) GROUP BY asset_id
   ), ingest AS MATERIALIZED (
    SELECT asset_id,sum(accepted_bytes)::text AS accepted_bytes,count(*)::int AS accepted_sources,
     sum(duration_ms)::text AS known_ingest_duration_ms,count(duration_ms)::int AS known_duration_sources,
     count(*) FILTER(WHERE duration_ms IS NULL)::int AS unknown_duration_sources
    FROM video_ingest_receipts WHERE tenant_id=$1 AND accepted_at>=$2 AND accepted_at<$3 AND ($4::uuid IS NULL OR asset_id=$4) GROUP BY asset_id
   ), auxiliary AS MATERIALIZED (
    SELECT asset_id,sum(accepted_bytes)::text AS accepted_bytes,count(*)::int AS accepted_sources,
     count(*) FILTER(WHERE track_type='audio')::int AS audio_sources,count(*) FILTER(WHERE track_type='text')::int AS text_sources,
     sum(duration_ms)::text AS known_audio_duration_ms,count(duration_ms)::int AS known_audio_duration_sources,
     count(*) FILTER(WHERE track_type='audio' AND duration_ms IS NULL)::int AS unknown_audio_duration_sources
    FROM track_ingest_receipts WHERE tenant_id=$1 AND accepted_at>=$2 AND accepted_at<$3 AND ($4::uuid IS NULL OR asset_id=$4) GROUP BY asset_id
   ), track_coverage AS MATERIALIZED (
    SELECT t.asset_id,count(*)::int AS tracks_without_history FROM text_tracks t JOIN assets a ON a.id=t.asset_id
    LEFT JOIN track_ingest_receipts r ON r.track_id=t.id AND r.tenant_id=$1
    WHERE a.tenant_id=$1 AND a.status NOT IN ('deleting','deleted') AND t.status NOT IN ('deleting','deleted')
     AND t.is_internal_source IS DISTINCT FROM true AND t.source_track_id IS NULL AND t.source_text IS NULL
     AND r.track_id IS NULL AND ($4::uuid IS NULL OR a.id=$4) GROUP BY t.asset_id
   ), ids AS (SELECT asset_id FROM video_storage_usage WHERE tenant_id=$1 AND ($4::uuid IS NULL OR asset_id=$4) UNION SELECT asset_id FROM delivery UNION SELECT asset_id FROM ingest UNION SELECT asset_id FROM auxiliary UNION SELECT asset_id FROM track_coverage),
   rows AS MATERIALIZED (
    SELECT i.asset_id,COALESCE(v.title,a.title,(SELECT asset_snapshot->>'title' FROM video_delivery_receipts r WHERE r.tenant_id=$1 AND r.asset_id=i.asset_id ORDER BY started_at DESC,id DESC LIMIT 1),(SELECT title FROM video_ingest_receipts WHERE asset_id=i.asset_id AND tenant_id=$1),(SELECT title FROM track_ingest_receipts WHERE asset_id=i.asset_id AND tenant_id=$1 ORDER BY accepted_at DESC,track_id LIMIT 1),'Video eliminado') AS title,
     COALESCE(a.status,'deleted') AS status,v.bytes::text AS storage_bytes,v.status AS storage_status,
     v.measured_started_at,v.measured_finished_at,v.error_code AS storage_error,
     (v.bytes IS NOT NULL AND (v.status<>'complete' OR v.measured_generation IS DISTINCT FROM v.generation OR v.measured_finished_at IS NULL OR v.measured_finished_at<now()-interval '20 minutes')) AS stale,
     COALESCE(d.confirmed_bytes,'0') AS confirmed_bytes,COALESCE(d.completed_requests,0) AS completed_requests,
     COALESCE(d.incomplete_requests,0) AS incomplete_requests,COALESCE(d.pending_requests,0) AS pending_requests,
     COALESCE(ig.accepted_bytes,'0') AS accepted_bytes,COALESCE(ig.accepted_sources,0) AS accepted_sources,
     ig.known_ingest_duration_ms,COALESCE(ig.known_duration_sources,0) AS known_duration_sources,COALESCE(ig.unknown_duration_sources,0) AS unknown_duration_sources,
     CASE WHEN history.asset_id IS NULL AND (CASE WHEN a.id IS NOT NULL THEN a.source_asset_id IS NULL AND a.clip_spec IS NULL ELSE v.is_internal_clip IS DISTINCT FROM true END) THEN 1 ELSE 0 END AS assets_without_history,
     COALESCE(ai.accepted_bytes,'0') AS aux_accepted_bytes,
     COALESCE(ai.accepted_sources,0) AS aux_accepted_sources,
     COALESCE(ai.audio_sources,0) AS aux_audio_sources,
     COALESCE(ai.text_sources,0) AS aux_text_sources,
     ai.known_audio_duration_ms AS aux_known_audio_duration_ms,
     COALESCE(ai.known_audio_duration_sources,0) AS aux_known_audio_duration_sources,
     COALESCE(ai.unknown_audio_duration_sources,0) AS aux_unknown_audio_duration_sources,
     COALESCE(tc.tracks_without_history,0) AS aux_tracks_without_history,
     d.known_duration_ms,COALESCE(d.unknown_duration_requests,0) AS unknown_duration_requests
    FROM ids i LEFT JOIN video_storage_usage v ON v.asset_id=i.asset_id AND v.tenant_id=$1
    LEFT JOIN assets a ON a.id=i.asset_id AND a.tenant_id=$1 LEFT JOIN delivery d ON d.asset_id=i.asset_id
    LEFT JOIN auxiliary ai ON ai.asset_id=i.asset_id LEFT JOIN track_coverage tc ON tc.asset_id=i.asset_id
    LEFT JOIN ingest ig ON ig.asset_id=i.asset_id LEFT JOIN video_ingest_receipts history ON history.asset_id=i.asset_id AND history.tenant_id=$1
   ), page AS (SELECT * FROM rows ORDER BY asset_id LIMIT $5 OFFSET $6)
   SELECT count(*)::int AS total_row_count,
    jsonb_build_object('auxiliary_ingest',jsonb_build_object('accepted_bytes',COALESCE(sum(aux_accepted_bytes::numeric),0)::text,'accepted_sources',COALESCE(sum(aux_accepted_sources),0),'audio_sources',COALESCE(sum(aux_audio_sources),0),'text_sources',COALESCE(sum(aux_text_sources),0),'known_audio_duration_ms',sum(aux_known_audio_duration_ms::numeric)::text,'known_audio_duration_sources',COALESCE(sum(aux_known_audio_duration_sources),0),'unknown_audio_duration_sources',COALESCE(sum(aux_unknown_audio_duration_sources),0),'tracks_without_history',COALESCE(sum(aux_tracks_without_history),0)),'ingest',jsonb_build_object('accepted_bytes',COALESCE(sum(accepted_bytes::numeric),0)::text,'accepted_sources',COALESCE(sum(accepted_sources),0),
     'known_duration_ms',sum(known_ingest_duration_ms::numeric)::text,'known_duration_sources',COALESCE(sum(known_duration_sources),0),'unknown_duration_sources',COALESCE(sum(unknown_duration_sources),0),'assets_without_history',COALESCE(sum(assets_without_history),0)),'storage',jsonb_build_object('observed_bytes',sum(storage_bytes::numeric)::text,
     'measured_assets',count(*) FILTER(WHERE storage_bytes IS NOT NULL),'unknown_assets',count(*) FILTER(WHERE storage_bytes IS NULL),
     'stale_assets',count(*) FILTER(WHERE stale),'error_assets',count(*) FILTER(WHERE storage_status IN ('error','partial'))),
     'delivery',jsonb_build_object('confirmed_bytes',COALESCE(sum(confirmed_bytes::numeric),0)::text,
      'completed_requests',COALESCE(sum(completed_requests),0),'incomplete_requests',COALESCE(sum(incomplete_requests),0),
      'pending_requests',COALESCE(sum(pending_requests),0),'known_duration_ms',sum(known_duration_ms::numeric)::text,
      'unknown_duration_requests',COALESCE(sum(unknown_duration_requests),0)),
     'assets',COALESCE((SELECT jsonb_agg(jsonb_build_object('asset_id',asset_id,'title',title,'status',status,
      'auxiliary_ingest',jsonb_build_object('accepted_bytes',aux_accepted_bytes,'accepted_sources',aux_accepted_sources,'audio_sources',aux_audio_sources,'text_sources',aux_text_sources,'known_audio_duration_ms',aux_known_audio_duration_ms,'known_audio_duration_sources',aux_known_audio_duration_sources,'unknown_audio_duration_sources',aux_unknown_audio_duration_sources,'tracks_without_history',aux_tracks_without_history),
      'ingest',jsonb_build_object('accepted_bytes',accepted_bytes,'accepted_sources',accepted_sources,'known_duration_ms',known_ingest_duration_ms,'known_duration_sources',known_duration_sources,'unknown_duration_sources',unknown_duration_sources,'assets_without_history',assets_without_history),
      'storage',jsonb_build_object('observed_bytes',storage_bytes,'status',COALESCE(storage_status,'pending'),
       'started_at',measured_started_at,'finished_at',measured_finished_at,'stale',COALESCE(stale,false),'error',storage_error),
      'delivery',jsonb_build_object('confirmed_bytes',confirmed_bytes,'completed_requests',completed_requests,
       'incomplete_requests',incomplete_requests,'pending_requests',pending_requests,'known_duration_ms',known_duration_ms,
       'unknown_duration_requests',unknown_duration_requests)) ORDER BY asset_id) FROM page),'[]'::jsonb)) AS data FROM rows`,
        [...values, limit, (page - 1) * limit],
      );
      if (
        result.rows[0].total_row_count >
        (options.export ? USAGE_CSV_MAX_ASSETS : 100000)
      )
        throw apiError(
          413,
          "usage_query_limit",
          "Select one asset to reduce the usage query.",
        );
      return {
        ...result.rows[0],
        page,
        limit,
        timeframe: [q.start, q.end],
        policy: {
          measurement: "server-response-flush",
          storage: "last-paged-observation",
          storage_refresh_minutes: 15,
          ingest: {
            measurement: "accepted-primary-source",
            duration: "source-probe-at-ready-publication",
            retention_days: 90,
            excluded: [
              "internal-clips",
              "auxiliary-audio-text",
              "uncommitted-transfers",
            ],
            history_coverage:
              "inventory-assets-without-retained-primary-history",
          },
          auxiliary_ingest: {
            measurement: "accepted-auxiliary-source",
            duration: "audio-source-probe-at-ready-publication",
            text_duration: "not-applicable",
            retention_days: 90,
            excluded: ["internal-copied-tracks", "uncommitted-transfers"],
            history_coverage:
              "active-retained-tracks-without-retained-source-history",
          },
          max_receipts: 1000000,
          max_assets: 100000,
          private_mux_billing_parity: false,
        },
      };
    });
  } catch (error) {
    if ((error as { code?: string }).code === "57014")
      throw apiError(
        503,
        "usage_query_timeout",
        "Usage query timed out; select a shorter period.",
      );
    throw error;
  }
}
export async function usageRoutes(app: FastifyInstance) {
  for (const path of ["/v1/usage", "/video/v1/usage"]) {
    const security = path.startsWith("/video/")
      ? [{ muxToken: [] }]
      : [{ apiKey: [] }];
    app.get(
      path,
      {
        schema: {
          tags: ["Usage"],
          querystring: usageQuerySchema,
          description:
            "Owned observed storage and server response delivery. Not invoices or watched time.",
          security,
        },
      },
      (req) => readUsage(req.tenantId, usageParameters(req.url)),
    );
    app.get(
      path + "/export.csv",
      {
        schema: {
          tags: ["Usage"],
          produces: ["text/csv"],
          querystring: usageExportQuerySchema,
          description:
            "Complete owned usage CSV v1 (default), v2 with primary ingest or v3 with auxiliary sources, summary and all matching assets in one snapshot. Max10000assets/20MiB; no pagination or invoice/parity claim.",
          security,
          response: { 200: { type: "string" } },
        },
      },
      async (req, reply) => {
        const q = usageParameters(req.url, true),
          data = await readUsage(req.tenantId, q, { export: true });
        const csv = encodeUsageCSV(data, req.tenantId, new Date(), q.schema);
        return reply
          .type("text/csv; charset=utf-8")
          .header(
            "Content-Disposition",
            'attachment; filename="orilla-consumo.csv"',
          )
          .header("Cache-Control", "private, no-store")
          .header("X-Content-Type-Options", "nosniff")
          .send(csv);
      },
    );
  }
}
