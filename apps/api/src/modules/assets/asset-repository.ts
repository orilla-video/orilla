import { pool } from "../../../../../packages/core/infrastructure/db.js";
import type { Asset } from "../../../../../packages/core/types.js";
import { apiError } from "../../shared/auth.js";

export async function findAsset(tenantId: string, id: string) {
  const result = await pool.query<Asset>(
    "SELECT * FROM assets WHERE id=$1 AND tenant_id=$2",
    [id, tenantId],
  );
  if (!result.rowCount) throw apiError(404, "NOT_FOUND", "Video not found.");
  return result.rows[0];
}

export async function listAssets(
  tenantId: string,
  options: { cursor?: string; limit?: number },
) {
  const limit = options.limit ?? 30;
  let cursor: Asset | undefined;
  if (options.cursor) cursor = await findAsset(tenantId, options.cursor);
  const result = await pool.query<Asset>(
    `SELECT * FROM assets WHERE tenant_id=$1 AND status<>'deleted' ${cursor ? "AND (created_at,id)<($3,$4)" : ""} ORDER BY created_at DESC,id DESC LIMIT $2`,
    cursor
      ? [tenantId, limit + 1, cursor.created_at, cursor.id]
      : [tenantId, limit + 1],
  );
  return {
    assets: result.rows.slice(0, limit),
    nextCursor: result.rows.length > limit ? result.rows[limit - 1].id : null,
  };
}
