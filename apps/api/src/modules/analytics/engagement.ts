import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { performance } from "node:perf_hooks";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import type { EngagementProjection } from "../../../../../packages/data/src/engagement.js";
import {
  EngagementAccumulator,
  engagementHotspots,
} from "../../../../../packages/data/src/engagement-summary.js";
import { apiError } from "../../shared/auth.js";
import { engagementQuery, engagementLookup } from "./engagement-query.js";

type Target = "assets" | "videos" | "playback-ids";
const ready =
  "v.engagement->>'version'='1' AND v.engagement->>'status'='ready'";
const budget = () =>
  apiError(
    413,
    "engagement_limit",
    "Engagement query exceeds its bounded processing budget.",
  );

async function resource(
  db: PoolClient,
  tenant: string,
  target: Target,
  id: string,
) {
  if (target === "videos") {
    if (!id.trim() || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id))
      throw apiError(
        400,
        "invalid_parameters",
        "Provide an opaque video ID up to 128 characters.",
      );
    return id;
  }
  const valid =
    target === "assets"
      ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        )
      : /^[a-zA-Z0-9_-]{1,128}$/.test(id);
  if (!valid) throw apiError(404, "not_found", "Content not found.");
  const row =
    target === "assets"
      ? await db.query(
          "SELECT id FROM assets WHERE tenant_id=$1 AND id=$2 AND status NOT IN ('deleting','deleted')",
          [tenant, id],
        )
      : await db.query(
          "SELECT COALESCE(p.id,a.playback_id::text) AS id FROM assets a LEFT JOIN playback_ids p ON p.asset_id=a.id AND p.id=$2 WHERE a.tenant_id=$1 AND (a.playback_id::text=lower($2) OR p.id=$2) AND a.status NOT IN ('deleting','deleted') LIMIT 1",
          [tenant, id],
        );
  if (!row.rowCount) throw apiError(404, "not_found", "Content not found.");
  return row.rows[0].id as string;
}

export async function dataEngagementRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"])
    for (const target of ["assets", "videos", "playback-ids"] as const)
      for (const kind of ["heatmap", "hotspots"] as const) {
        app.get<{ Params: { id: string } }>(
          `${prefix}/engagement/${target}/:id/${kind}`,
          async (req) => {
            const lookup = engagementLookup(req.url, target, req.params.id),
              q = engagementQuery(lookup.url, req.tenantId, kind);
            try {
              return await transaction(async (db) => {
                const started = performance.now(),
                  check = () => {
                    if (performance.now() - started > 15000) throw budget();
                  };
                await db.query(
                  "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
                );
                await db.query("SET LOCAL statement_timeout='5000ms'");
                const id = await resource(db, req.tenantId, target, lookup.id);
                check();
                const values = [...q.values, id],
                  bind = "$" + values.length;
                const identity =
                  target === "videos"
                    ? `v.projection->>'videoId'=${bind}`
                    : target === "playback-ids"
                      ? `v.engagement->>'playbackId'=${bind}`
                      : `(v.engagement->>'assetId'=${bind} OR (v.engagement->>'assetId' IS NULL AND v.projection->>'videoId'=${bind}))`;
                const where = q.where + " AND " + identity;
                const stats = (
                  await db.query(
                    `SELECT count(*) AS selected,count(*) FILTER(WHERE ${ready}) AS eligible,
      min((v.engagement->>'durationMs')::integer) FILTER(WHERE ${ready}) AS minimum,
      max((v.engagement->>'durationMs')::integer) FILTER(WHERE ${ready}) AS maximum,
      sum(CASE WHEN ${ready} THEN jsonb_array_length(v.engagement->'ranges') ELSE 0 END) AS ranges
      FROM data_views v WHERE ${where}`,
                    values,
                  )
                ).rows[0];
                check();
                const selected = Number(stats.selected),
                  eligible = Number(stats.eligible),
                  ranges = Number(stats.ranges ?? 0);
                if (
                  !Number.isSafeInteger(selected) ||
                  selected > 100000 ||
                  !Number.isSafeInteger(ranges) ||
                  ranges > 1000000
                )
                  throw budget();
                const duration = eligible ? Number(stats.maximum) : null;
                if (
                  eligible &&
                  duration! - Number(stats.minimum) >
                    Math.max(250, duration! * 0.01)
                )
                  throw apiError(
                    409,
                    "duration_conflict",
                    "The selected views describe incompatible content durations.",
                  );
                let heatmap: number[] = [],
                  retention: number[] = [];
                if (duration !== null) {
                  const accumulator = new EngagementAccumulator(duration);
                  await db.query(
                    `DECLARE engagement_views NO SCROLL CURSOR FOR SELECT v.engagement FROM data_views v WHERE ${where} AND ${ready} ORDER BY v.id`,
                    values,
                  );
                  while (true) {
                    check();
                    const batch = await db.query(
                      "FETCH FORWARD 100 FROM engagement_views",
                    );
                    check();
                    if (!batch.rowCount) break;
                    for (const row of batch.rows)
                      accumulator.add(row.engagement as EngagementProjection);
                  }
                  await db.query("CLOSE engagement_views");
                  check();
                  const summary = accumulator.summary();
                  if (summary.eligibleViews !== eligible)
                    throw apiError(
                      409,
                      "projection_conflict",
                      "Engagement projection is inconsistent.",
                    );
                  heatmap = summary.heatmap;
                  retention = summary.retention;
                }
                const hotspots =
                  kind === "hotspots" && duration !== null
                    ? engagementHotspots(
                        heatmap,
                        duration,
                        eligible,
                        q.direction,
                      )
                    : [];
                check();
                const data = {
                  [target === "assets"
                    ? "asset_id"
                    : target === "videos"
                      ? "video_id"
                      : "playback_id"]: id,
                  ...(kind === "heatmap"
                    ? { heatmap }
                    : {
                        hotspots:
                          q.limit === undefined
                            ? hotspots
                            : hotspots.slice(0, q.limit),
                      }),
                };
                return {
                  data,
                  timeframe: q.timeframe,
                  total_row_count:
                    kind === "heatmap" ? (eligible ? 1 : 0) : hotspots.length,
                  orilla: {
                    algorithm: "orilla.playback-ranges.v1",
                    duration_ms: duration,
                    bucket_count: heatmap.length,
                    selected_views: selected,
                    eligible_views: eligible,
                    excluded_views: selected - eligible,
                    status: eligible
                      ? "ready"
                      : selected
                        ? "coverage_unavailable"
                        : "no_views",
                    retention,
                  },
                };
              });
            } catch (e) {
              if ((e as { code?: string })?.code === "57014") throw budget();
              throw e;
            }
          },
        );
      }
}
