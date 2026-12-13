import type { FastifyInstance } from "fastify";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";
import { usageParameters, usageQuerySchema } from "../usage/usage.js";
import type { DeliveryTier } from "../../../../../packages/core/usage/usage.js";
type ReportRow = {
  asset_id: string;
  asset_snapshot: {
    duration: number;
    resolution_tier: DeliveryTier;
    created_at: string;
    passthrough?: string | null;
  };
  current_state: string;
  total_ms: number;
  ms_720: number | null;
  ms_1080: number | null;
  ms_1440: number | null;
  ms_2160: number | null;
  ms_audio: number | null;
};

export async function compatibleDeliveryUsageRoutes(app: FastifyInstance) {
  app.get(
    "/video/v1/delivery-usage",
    {
      schema: {
        tags: ["Delivery Usage"],
        querystring: usageQuerySchema,
        security: [{ muxToken: [] }],
        description:
          "Observed full-media seconds. Unknown duration/resolution and incomplete responses are reported as coverage, not zero. Default window13to12hours ago; an explicit timeframe can query recent data.",
      },
    },
    async (req) => {
      const url = new URL(req.url, "http://usage.local"),
        now = Date.now() / 1000;
      if (url.searchParams.has("live_stream_id"))
        throw apiError(400, "unsupported_option", "Live usage is deferred.");
      if (!url.searchParams.has("timeframe[]"))
        for (const value of [now - 13 * 3600, now - 12 * 3600])
          url.searchParams.append("timeframe[]", String(value));
      const q = usageParameters(url.href);
      if (q.start < now - 90 * 86400)
        throw apiError(
          400,
          "invalid_parameters",
          "Delivery usage is available within the last90days.",
        );
      const params = [
        req.tenantId,
        new Date(q.start * 1000),
        new Date(q.end * 1000),
        q.asset,
      ];
      try {
        return await transaction(async (db) => {
          await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
          await db.query("SET LOCAL statement_timeout='5000ms'");
          const budget = await db.query(
            `SELECT count(*)::int AS n FROM (SELECT 1 FROM video_delivery_receipts
    WHERE tenant_id=$1 AND started_at>=$2 AND started_at<$3 AND ($4::uuid IS NULL OR asset_id=$4) LIMIT 1000001) limited`,
            params,
          );
          if (budget.rows[0].n > 1000000)
            throw apiError(
              413,
              "usage_query_limit",
              "Reduce the period or select one asset.",
            );
          const selected = `SELECT *,COALESCE(outcome='complete' AND kind IN ('segment','download','master') AND media_duration_ms IS NOT NULL
    AND resolution_tier IN ('audio-only','720p','1080p','1440p','2160p')
    AND asset_snapshot->>'resolution_tier' IN ('audio-only','720p','1080p','1440p','2160p')
    AND jsonb_typeof(asset_snapshot->'duration')='number' AND jsonb_typeof(asset_snapshot->'created_at')='string',false) AS eligible
    FROM video_delivery_receipts WHERE tenant_id=$1 AND started_at>=$2 AND started_at<$3 AND ($4::uuid IS NULL OR asset_id=$4)`;
          const result = await db.query(
            `WITH selected AS MATERIALIZED (${selected}), grouped AS MATERIALIZED (
    SELECT asset_id,sum(media_duration_ms) AS total_ms,
     sum(media_duration_ms) FILTER(WHERE resolution_tier='720p') AS ms_720,
     sum(media_duration_ms) FILTER(WHERE resolution_tier='1080p') AS ms_1080,
     sum(media_duration_ms) FILTER(WHERE resolution_tier='1440p') AS ms_1440,
     sum(media_duration_ms) FILTER(WHERE resolution_tier='2160p') AS ms_2160,
     sum(media_duration_ms) FILTER(WHERE resolution_tier='audio-only') AS ms_audio
    FROM selected WHERE eligible GROUP BY asset_id HAVING sum(media_duration_ms)>0
   ), page AS (
    SELECT g.*,last.asset_snapshot,COALESCE(a.status,'deleted') AS current_state FROM grouped g
    CROSS JOIN LATERAL(SELECT asset_snapshot FROM video_delivery_receipts r WHERE r.tenant_id=$1 AND r.asset_id=g.asset_id
     AND r.started_at>=$2 AND r.started_at<$3 AND r.outcome='complete' AND r.kind IN ('segment','download','master') AND r.media_duration_ms IS NOT NULL AND r.resolution_tier IS NOT NULL
     AND r.asset_snapshot->>'resolution_tier' IN ('audio-only','720p','1080p','1440p','2160p')
     AND jsonb_typeof(r.asset_snapshot->'duration')='number' AND jsonb_typeof(r.asset_snapshot->'created_at')='string'
     ORDER BY started_at DESC,id DESC LIMIT 1) last
    LEFT JOIN assets a ON a.id=g.asset_id AND a.tenant_id=$1 ORDER BY g.total_ms DESC,g.asset_id LIMIT $5 OFFSET $6
   ) SELECT (SELECT count(*)::int FROM grouped) AS total_row_count,
    COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY total_ms DESC,asset_id) FROM page),'[]'::jsonb) AS reports,
    jsonb_build_object('pending_requests',count(*) FILTER(WHERE outcome='pending'),
     'incomplete_requests',count(*) FILTER(WHERE outcome='incomplete'),
     'excluded_completed_requests',count(*) FILTER(WHERE outcome='complete' AND kind IN ('segment','download','master') AND NOT eligible),
     'classified_completed_requests',count(*) FILTER(WHERE eligible)) AS coverage FROM selected`,
            [...params, q.limit, (q.page - 1) * q.limit],
          );
          const row = result.rows[0];
          if (row.total_row_count > 100000)
            throw apiError(413, "usage_query_limit", "Select one asset.");
          const data = (row.reports as ReportRow[]).map((value) => {
            const snapshot = value.asset_snapshot,
              byResolution: Record<string, number> = {};
            for (const [column, key] of [
              ["ms_720", "tier_720p"],
              ["ms_1080", "tier_1080p"],
              ["ms_1440", "tier_1440p"],
              ["ms_2160", "tier_2160p"],
              ["ms_audio", "tier_audio_only"],
            ] as const)
              if (value[column] != null && Number(value[column]) > 0)
                byResolution[key] = Number(value[column]) / 1000;
            return {
              asset_id: value.asset_id,
              asset_duration: snapshot.duration,
              asset_resolution_tier: snapshot.resolution_tier,
              asset_state:
                value.current_state === "deleted"
                  ? "deleted"
                  : value.current_state === "errored"
                    ? "errored"
                    : "ready",
              asset_encoding_tier: "baseline",
              created_at: String(
                Math.floor(Date.parse(snapshot.created_at) / 1000),
              ),
              delivered_seconds: Number(value.total_ms) / 1000,
              delivered_seconds_by_resolution: byResolution,
              ...(typeof snapshot.passthrough === "string"
                ? { passthrough: snapshot.passthrough }
                : {}),
            };
          });
          return {
            data,
            total_row_count: row.total_row_count,
            page: q.page,
            limit: q.limit,
            timeframe: [q.start, q.end],
            orilla: {
              measurement: "server-response-flush",
              aggregation: "per-request",
              explicit_timeframe_availability: "immediate",
              asset_resolution_source: "highest-known-output",
              encoding_tier_label: "owned-baseline",
              coverage: row.coverage,
              private_mux_billing_parity: false,
            },
          };
        });
      } catch (error) {
        if ((error as { code?: string }).code === "57014")
          throw apiError(
            503,
            "usage_query_timeout",
            "Reduce the usage period.",
          );
        throw error;
      }
    },
  );
}
