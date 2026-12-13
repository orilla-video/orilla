import type { FastifyInstance } from "fastify";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";
import { MAX_CDN_TRACE_SELECTOR_LENGTH } from "../../../../../packages/data/src/cdn.js";
import { dataQuery } from "./query-contract.js";

export const CDN_TRACE_DIMENSION = "video_cdn_trace";
/** One bounded snapshot supplies rows, total and coverage; no historical backfill. */
export async function readCdnTraces(
  url: string,
  tenant: string,
  elements: boolean,
) {
  const q = dataQuery(url, tenant, [
    "limit",
    "page",
    "order_by",
    "order_direction",
  ]);
  const order = q.params.get("order_by") ?? "views";
  if (!["views", "value", "field"].includes(order))
    throw apiError(400, "unsupported_option", "Unsupported trace order.");
  try {
    return await transaction(async (db) => {
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await db.query("SET LOCAL statement_timeout='5000ms'");
      const selected = `SELECT v.id,v.projection->'cdnTrace' AS trace,COALESCE(v.projection->>'cdnTraceComplete'='true',false) AS complete FROM data_views v WHERE ${q.where}`;
      const budget = (
        await db.query(
          `SELECT count(*)::int AS views,COALESCE(sum(CASE WHEN jsonb_typeof(trace)='array' THEN jsonb_array_length(trace) ELSE 0 END),0)::bigint AS entries,
   max(CASE WHEN complete AND jsonb_typeof(trace)='array' THEN length(trace::text)-2*jsonb_array_length(trace)-GREATEST(jsonb_array_length(trace)-1,0) ELSE 0 END) AS selector_length
   FROM (${selected} LIMIT 100001) limited`,
          q.values,
        )
      ).rows[0];
      if (budget.views > 100000 || Number(budget.entries) > 1000000)
        throw apiError(
          413,
          "trace_query_limit",
          "Reduce the period or filters for CDN traces.",
        );
      // Whole-trace discovery must return selectors usable within bounded GET filters.
      if (!elements && budget.selector_length > MAX_CDN_TRACE_SELECTOR_LENGTH)
        throw apiError(
          413,
          "trace_selector_limit",
          "A complete trace exceeds the filter selector limit; query elements or individual views.",
        );
      const grouped = elements
        ? `SELECT value,count(*)::int AS total_count FROM (
   SELECT DISTINCT m.id,e.value FROM matched m CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(m.trace)='array' THEN m.trace ELSE '[]'::jsonb END) e(value)
  ) memberships GROUP BY value`
        : `SELECT trace AS value,count(*)::int AS total_count FROM matched WHERE jsonb_typeof(trace)='array' AND complete GROUP BY trace`;
      const ordering =
        order === "field"
          ? `value ${q.direction}`
          : `total_count ${q.direction},value ASC`;
      const params = [...q.values, q.limit, q.offset],
        limit = "$" + (params.length - 1),
        offset = "$" + params.length;
      const row = (
        await db.query(
          `WITH matched AS MATERIALIZED (${selected}),grouped AS MATERIALIZED (${grouped}),
   page AS(SELECT * FROM grouped ORDER BY ${ordering} LIMIT ${limit} OFFSET ${offset})
   SELECT (SELECT count(*)::int FROM grouped) AS total_row_count,
    COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY ${ordering}) FROM page),'[]'::jsonb) AS data,
    jsonb_build_object('selected_views',count(*),'observed_views',count(*) FILTER(WHERE jsonb_typeof(trace)='array'),
     'unknown_views',count(*) FILTER(WHERE jsonb_typeof(trace) IS DISTINCT FROM 'array'),
     'incomplete_trace_views',count(*) FILTER(WHERE jsonb_typeof(trace)='array' AND NOT complete)) AS coverage FROM matched`,
          params,
        )
      ).rows[0];
      const data = (
        row.data as Array<{ value: string | string[]; total_count: number }>
      ).map((item) => ({
        ...item,
        value: Array.isArray(item.value)
          ? "[" + item.value.join(",") + "]"
          : item.value,
      }));
      return {
        data,
        total_row_count: row.total_row_count,
        page: q.offset / q.limit + 1,
        limit: q.limit,
        timeframe: q.timeframe,
        orilla: {
          algorithm: "orilla.cdn-trace.v1",
          dimension: CDN_TRACE_DIMENSION,
          mode: elements ? "elements" : "traces",
          coverage: row.coverage,
          max_selector_characters: MAX_CDN_TRACE_SELECTOR_LENGTH,
          partial_count_policy: "known_membership_lower_bound",
          max_views: 100000,
          max_trace_entries: 1000000,
          sql_timeout_ms: 5000,
        },
      };
    });
  } catch (error) {
    if ((error as { code?: string }).code === "57014")
      throw apiError(
        503,
        "trace_query_timeout",
        "Reduce the period or filters for CDN traces.",
      );
    throw error;
  }
}
export async function dataCdnTraceRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"])
    app.get<{ Params: { id: string } }>(
      prefix + "/dimensions/:id/elements",
      {
        schema: {
          tags: ["Dimensions"],
          description:
            "Observed provider counts per view for video_cdn_trace, with explicit unknown/incomplete coverage.",
          security:
            prefix === "/data/v1" ? [{ muxToken: [] }] : [{ apiKey: [] }],
        },
      },
      (req) => {
        if (req.params.id !== CDN_TRACE_DIMENSION)
          throw apiError(
            400,
            "unsupported_dimension",
            "Elements require a supported trace dimension.",
          );
        return readCdnTraces(req.url, req.tenantId, true);
      },
    );
}
