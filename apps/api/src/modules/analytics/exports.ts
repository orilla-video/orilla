import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import {
  DATA_VIEW_CSV_SCHEMA,
  utcExportWindow,
} from "../../../../../packages/data/src/view-export-csv.js";
import { apiError } from "../../shared/auth.js";
import { dataViewExportLink } from "./export-download.js";

function noOptions(req: FastifyRequest) {
  if (new URL(req.url, "http://local").searchParams.size)
    throw apiError(
      400,
      "invalid_parameters",
      "Daily exports do not support filters or query options.",
    );
}

/** One statement snapshot keeps date manifests and pending state consistent; only immutable published bytes receive links. */
export async function discoverDataViewExports(tenantId: string) {
  const rows = (
    await pool.query(
      `SELECT e.export_date::text AS export_date,e.status AS job_status,e.requested_generation,
    e.completed_generation,e.error_code,e.next_attempt_at,f.id AS file_id,f.generation,f.schema_id,f.row_count,
    f.uncompressed_bytes,f.compressed_bytes,f.sha256,f.snapshot_at,f.generated_at,f.expires_at
    FROM data_view_exports e LEFT JOIN data_view_export_files f ON f.id=e.published_file_id AND f.tenant_id=e.tenant_id
      AND f.status='published' AND f.expires_at>now()
    WHERE e.tenant_id=$1 AND e.export_date<(now() AT TIME ZONE 'UTC')::date
      AND (e.export_date>=(now() AT TIME ZONE 'UTC')::date-7 OR f.id IS NOT NULL)
    ORDER BY e.export_date DESC LIMIT 32`,
      [tenantId],
    )
  ).rows;
  const data = await Promise.all(
    rows
      .filter((row) => row.file_id)
      .map(async (row) => ({
        export_date: row.export_date as string,
        files: [
          {
            ...(await dataViewExportLink(row.file_id, tenantId)),
            type: "csv",
            version: DATA_VIEW_CSV_SCHEMA.version,
            schema_id: row.schema_id as string,
            revision_id: row.file_id as string,
            generation: row.generation as string,
            row_count: row.row_count as number,
            uncompressed_bytes: Number(row.uncompressed_bytes),
            compressed_bytes: Number(row.compressed_bytes),
            sha256: row.sha256 as string,
            snapshot_at: row.snapshot_at.toISOString() as string,
            generated_at: row.generated_at.toISOString() as string,
            expires_at: row.expires_at.toISOString() as string,
          },
        ],
      })),
  );
  const timeframe = data.length
    ? [
        utcExportWindow(data.at(-1)!.export_date).start.getTime() / 1000,
        utcExportWindow(data[0].export_date).end.getTime() / 1000,
      ]
    : [];
  return {
    data,
    timeframe,
    total_row_count: data.length,
    meta: {
      scope: "environment",
      timezone: "UTC",
      schema: DATA_VIEW_CSV_SCHEMA,
      days: rows.map((row) => ({
        export_date: row.export_date as string,
        status: row.job_status as string,
        has_file: Boolean(row.file_id),
        requested_generation: row.requested_generation as string,
        completed_generation: row.completed_generation as string,
        error_code: row.error_code as string | null,
        next_attempt_at: row.next_attempt_at.toISOString() as string,
      })),
    },
  };
}

export async function dataViewExportRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"])
    app.get(
      prefix + "/exports/views",
      { schema: { tags: ["Data exports"] } },
      async (req, reply) => {
        reply.header("Cache-Control", "no-store");
        noOptions(req);
        return discoverDataViewExports(req.tenantId);
      },
    );
  app.get(
    "/data/v1/exports",
    { schema: { deprecated: true, tags: ["Data exports"] } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store").header("Deprecation", "true");
      noOptions(req);
      const result = await discoverDataViewExports(req.tenantId),
        data = result.data.flatMap((day) => day.files.map((file) => file.path));
      return {
        data,
        timeframe: result.timeframe,
        total_row_count: data.length,
      };
    },
  );
}
