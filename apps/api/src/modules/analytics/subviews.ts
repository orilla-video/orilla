import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { performance } from "node:perf_hooks";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import type {
  SubviewSegment,
  SubviewDimension,
} from "../../../../../packages/data/src/subviews.js";
import { apiError } from "../../shared/auth.js";
import { DATA_DIMENSIONS } from "./query-contract.js";
import {
  subviewDimensions,
  subviewQuery,
  type SubviewQuery,
  type SubviewOperation,
} from "./subviews-query.js";
import { SubviewAccumulator, subviewBudget } from "./subviews-aggregate.js";

const ready = "v.subviews->>'version'='1' AND v.subviews->>'status'='ready'";
const first =
  "COALESCE((v.subviews->>'firstOccurredAt')::double precision,EXTRACT(EPOCH FROM v.first_event_at)*1000)";
const finalized = "v.finalized_at IS NOT NULL";
async function aggregate(
  db: PoolClient,
  q: SubviewQuery,
  dimension: string | undefined,
  now: number,
) {
  const started = performance.now(),
    check = () => {
      if (performance.now() - started > 15000) throw subviewBudget();
    };
  await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await db.query("SET LOCAL statement_timeout='5000ms'");
  const values = [...q.values, q.type],
    type = "$" + values.length;
  const intervals = `s.view_id=v.id AND s.tenant_id=v.tenant_id AND s.subview_type=${type} AND s.start_ms<$3 AND s.end_ms>$2`;
  const usable = `(${ready}) AND ((v.subviews->>'playingTimeMs')::double precision=0 OR EXISTS(SELECT 1 FROM data_subviews s WHERE ${intervals}))`;
  const stats = (
    await db.query(
      `SELECT count(*) AS scanned,count(*) FILTER(WHERE ${finalized}) AS selected,
  count(*) FILTER(WHERE ${finalized} AND ${usable}) AS usable,
  count(*) FILTER(WHERE ${finalized} AND (${ready}) AND (v.subviews->>'unplacedPlayingTimeMs')::double precision>0) AS unplaced,
  min(${first}) FILTER(WHERE v.finalized_at IS NULL) AS pending
  FROM data_views v WHERE ${q.viewWhere}`,
      values,
    )
  ).rows[0];
  check();
  const selected = Number(stats.selected),
    eligible = Number(stats.usable);
  if (
    !Number.isSafeInteger(Number(stats.scanned)) ||
    Number(stats.scanned) > 100000
  )
    throw subviewBudget();
  const where = `${q.viewWhere} AND ${finalized} AND (${ready})`;
  const count = Number(
    (
      await db.query(
        `SELECT count(*) AS n FROM data_views v JOIN data_subviews s ON ${intervals} WHERE ${where}`,
        values,
      )
    ).rows[0].n,
  );
  check();
  if (!Number.isSafeInteger(count) || count > 1000000) throw subviewBudget();
  const accumulator = new SubviewAccumulator(q, dimension);
  // Select only retained view dimensions actually needed by this query. All SQL
  // fragments and JSON keys come from the static dimension catalog.
  const needed = new Set([
    ...q.viewFilters.map((f) => f.dimension),
    ...(q.dimension ? [q.dimension] : []),
    ...(dimension ? [dimension] : []),
  ]);
  const attrs = [...needed]
    .filter((key) => DATA_DIMENSIONS.has(key))
    .flatMap((key) => ["'" + key + "'", DATA_DIMENSIONS.get(key)!])
    .join(",");
  const scan = async (
    consume: (
      segment: SubviewSegment,
      view: Record<string, string | null>,
    ) => void,
  ) => {
    await db.query(
      `DECLARE subview_intervals NO SCROLL CURSOR FOR SELECT s.subview_type,s.from_sequence,s.to_sequence,s.start_ms,s.end_ms,s.playing_ms,s.attrs,s.attribution,jsonb_build_object(${attrs}) AS dimensions
   FROM data_views v JOIN data_subviews s ON ${intervals} WHERE ${where} ORDER BY v.id,s.to_sequence`,
      values,
    );
    while (true) {
      check();
      const batch = await db.query("FETCH FORWARD 250 FROM subview_intervals");
      check();
      if (!batch.rowCount) break;
      for (const row of batch.rows)
        consume(
          {
            type: row.subview_type,
            fromSequence: row.from_sequence,
            toSequence: row.to_sequence,
            startedAt: row.start_ms,
            endedAt: row.end_ms,
            playingTimeMs: row.playing_ms,
            attributes: row.attrs,
            attribution: row.attribution,
          },
          row.dimensions,
        );
    }
    await db.query("CLOSE subview_intervals");
    check();
  };
  await scan((segment, view) => accumulator.add(segment, view));
  const coverage = {
    selected_views: selected,
    usable_views: eligible,
    excluded_views: selected - eligible,
    unplaced_views: Number(stats.unplaced),
    unknown_group_ms: accumulator.unknownGroupMs,
  };
  const orilla = {
    algorithm: "orilla.subview-counters.v1",
    status: eligible ? "ready" : selected ? "coverage_unavailable" : "no_views",
    overall_ms: accumulator.totalMs,
    coverage,
  };
  const meta = { subview_type: q.type, metric: "playing_time", unit: "ms" };
  const envelope = { meta, timeframe: q.timeframe, orilla };
  if (q.operation === "overall")
    return {
      ...envelope,
      data: { metric_value: accumulator.totalMs },
      total_row_count: null,
    };
  if (q.operation === "values")
    return {
      ...envelope,
      meta: { ...meta, dimension_name: dimension },
      ...accumulator.dimensionValues(),
    };
  const grouped = { ...envelope, meta: { ...meta, group_by: q.groupBy } };
  if (q.operation === "breakdown")
    return { ...grouped, ...accumulator.breakdown() };
  if (q.operation === "comparison")
    return {
      ...grouped,
      meta: { ...grouped.meta, dimension: q.dimension },
      data: accumulator.comparison(),
      total_row_count: q.comparisonValues.length,
    };
  const completeThrough = Math.max(
    q.timeframe[0] * 1000,
    Math.min(
      q.timeframe[1] * 1000,
      now - 60000,
      stats.pending === null ? Infinity : Number(stats.pending),
    ),
  );
  accumulator.prepareTimeseries(completeThrough);
  await scan((segment, view) => accumulator.addToTimeseries(segment, view));
  const data = accumulator.timeseries();
  check();
  return {
    ...grouped,
    meta: {
      ...grouped.meta,
      time_granularity: q.granularity,
      complete_through: new Date(completeThrough).toISOString(),
    },
    data,
    total_row_count: data.length,
    orilla: { ...orilla, breakdown: accumulator.ranking() },
  };
}

export async function dataSubviewRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"]) {
    app.get<{ Params: { type: string } }>(
      prefix + "/subview-metrics/:type/dimensions",
      async (req) => {
        const q = subviewQuery(
          req.url,
          req.tenantId,
          "dimensions",
          req.params.type,
        );
        return {
          data: {
            view: [...DATA_DIMENSIONS.keys()],
            subview: subviewDimensions(q.type),
          },
          total_row_count: null,
        };
      },
    );
    const register = (path: string, operation: SubviewOperation) =>
      app.get<{
        Params: { metric?: string; type: string; dimension?: string };
      }>(prefix + "/subview-metrics/" + path, async (req) => {
        if (
          req.params.metric !== undefined &&
          req.params.metric !== "playing_time"
        )
          throw apiError(
            400,
            "unsupported_metric",
            "Only playing_time subview metrics are supported.",
          );
        const now = Date.now(),
          q = subviewQuery(
            req.url,
            req.tenantId,
            operation,
            req.params.type,
            now,
          ),
          dimension = req.params.dimension;
        if (
          dimension !== undefined &&
          !DATA_DIMENSIONS.has(dimension) &&
          !subviewDimensions(q.type).includes(dimension as SubviewDimension)
        )
          throw apiError(
            400,
            "unsupported_dimension",
            "This subview dimension is not collected.",
          );
        try {
          return await transaction((db) => aggregate(db, q, dimension, now));
        } catch (e) {
          if ((e as { code?: string })?.code === "57014") throw subviewBudget();
          throw e;
        }
      });
    register(":type/dimensions/:dimension", "values");
    for (const [route, operation] of [
      ["overall", "overall"],
      ["breakdown", "breakdown"],
      ["comparison", "comparison"],
      ["breakdown-timeseries", "timeseries"],
    ] as const)
      register(":metric/:type/" + route, operation);
  }
}
