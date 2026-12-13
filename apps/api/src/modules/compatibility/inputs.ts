import type { FastifyInstance } from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { downloadObject } from "../../../../../packages/core/infrastructure/storage.js";
import type { StoredInputInfo } from "../../../../../packages/core/assets/inputs.js";
import { inspectInputFile } from "../../../../../packages/media/processing/encode.js";
import { uploadParams } from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";
import { InputInspectionLimit } from "./input-limit.js";
const inspecting = new Map<string, Promise<StoredInputInfo[]>>();
const admission = new InputInspectionLimit();
const publicInputs = (entries: StoredInputInfo[]) =>
  entries.map(({ track_id: _track, ...entry }) => entry);
export async function getInputInfo(tenant: string, id: string) {
  const row = (
    await pool.query(
      "SELECT id,generation,status,source_key,input_info,source_url FROM assets WHERE id=$1 AND tenant_id=$2 AND mux_managed AND status NOT IN ('deleted','deleting')",
      [id, tenant],
    )
  ).rows[0];
  if (!row) throw apiError(404, "not_found", "Asset not found.");
  const entries: StoredInputInfo[] = row.input_info ?? [
    { ...(row.source_url ? { settings: { url: row.source_url } } : {}) },
  ];
  if (entries[0]?.file || row.status !== "ready") return publicInputs(entries);
  const identity = `${tenant}:${id}:${row.generation}`;
  let pending = inspecting.get(identity);
  if (!pending) {
    pending = admission.run(async () => {
      const directory = await mkdtemp(join(tmpdir(), "input-info-")),
        signal = AbortSignal.timeout(120000);
      try {
        const path = join(directory, "source");
        await downloadObject(row.source_key, path, signal);
        const file = await inspectInputFile(path, signal);
        const saved = await pool.query(
          `UPDATE assets SET input_info=CASE WHEN input_info->0->'file' IS NOT NULL THEN input_info
     ELSE jsonb_set(COALESCE(input_info,$5::jsonb),'{0,file}',$6::jsonb,true) END
     WHERE id=$1 AND generation=$2 AND source_key=$3 AND tenant_id=$4 AND mux_managed AND status='ready' RETURNING input_info`,
          [
            id,
            row.generation,
            row.source_key,
            tenant,
            JSON.stringify(entries),
            JSON.stringify(file),
          ],
        );
        if (!saved.rowCount)
          throw apiError(404, "not_found", "Asset changed or was deleted.");
        return publicInputs(saved.rows[0].input_info);
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode) throw error;
        const active = await pool.query(
          "SELECT 1 FROM assets WHERE id=$1 AND tenant_id=$2 AND generation=$3 AND status='ready'",
          [id, tenant, row.generation],
        );
        if (!active.rowCount)
          throw apiError(404, "not_found", "Asset changed or was deleted.");
        if (signal.aborted)
          throw apiError(
            504,
            "input_info_timeout",
            "Source inspection timed out.",
          );
        throw apiError(
          409,
          "source_unavailable",
          "Retained source information is unavailable.",
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
    inspecting.set(identity, pending);
    void pending
      .finally(() => {
        if (inspecting.get(identity) === pending) inspecting.delete(identity);
      })
      .catch(() => {});
  }
  return pending;
}
export async function compatibleInputRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>(
    "/video/v1/assets/:id/input-info",
    { schema: { params: uploadParams, tags: ["Compatible Video"] } },
    async (req) => ({ data: await getInputInfo(req.tenantId, req.params.id) }),
  );
}
