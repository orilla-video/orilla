import type { PoolClient } from "pg";
import type {
  OperatorAllocation,
  OperatorLimits,
} from "../../contracts/operator.js";
import { recheckOperator, operatorError } from "./operator-credentials.js";
export const limitsFromRow = (
  row: Record<string, unknown>,
): OperatorLimits => ({
  max_assets: row.max_assets == null ? null : Number(row.max_assets),
  max_active_ingests:
    row.max_active_ingests == null ? null : Number(row.max_active_ingests),
  max_source_bytes:
    row.max_source_bytes == null ? null : Number(row.max_source_bytes),
  max_derived_bytes:
    row.max_derived_bytes == null ? null : Number(row.max_derived_bytes),
});
export const canonicalLimits = (limits: OperatorLimits) =>
  JSON.stringify(limitsFromRow(limits));
export async function operatorAudit(
  db: PoolClient,
  id: string,
  target: string,
  action: string,
  revision: number,
  outcome: "applied" | "failed" = "applied",
) {
  await db.query(
    "INSERT INTO operator_audit(credential_id,target_id,action,revision,outcome) VALUES($1,$2,$3,$4,$5)",
    [id, target, action, revision, outcome],
  );
  await db.query(
    "DELETE FROM operator_audit WHERE id IN(SELECT id FROM operator_audit WHERE created_at<now()-interval '90 days' ORDER BY created_at,id LIMIT 100 FOR UPDATE SKIP LOCKED)",
  );
}
export async function applyAllocation(
  db: PoolClient,
  id: string,
  environmentId: string,
  allocation: OperatorAllocation,
): Promise<OperatorAllocation> {
  const r = await db.query(
    "SELECT q.* FROM environment_quotas q WHERE q.tenant_id=$1 FOR UPDATE",
    [environmentId],
  );
  await recheckOperator(db, id, "allocation");
  if (!r.rowCount)
    throw operatorError(404, "NOT_FOUND", "Environment not found.");
  // Read the allocation only after acquiring the quota lock. A joined snapshot
  // taken before a lock wait may retain an allocation from an older revision.
  const allocationRow = (
    await db.query(
      "SELECT revision,limits FROM operator_allocations WHERE tenant_id=$1",
      [environmentId],
    )
  ).rows[0];
  const current = { ...r.rows[0], ...allocationRow };
  if (
    current.revision != null &&
    Number(current.revision) >= allocation.revision
  ) {
    if (
      Number(current.revision) === allocation.revision &&
      canonicalLimits(current.limits) === canonicalLimits(allocation.limits)
    )
      return { revision: allocation.revision, limits: limitsFromRow(current) };
    throw operatorError(
      409,
      "ALLOCATION_CONFLICT",
      "A newer or different allocation already exists.",
    );
  }
  const l = allocation.limits;
  await db.query(
    "UPDATE environment_quotas SET max_assets=$2,max_active_ingests=$3,max_source_bytes=$4,max_derived_bytes=$5,updated_at=clock_timestamp() WHERE tenant_id=$1",
    [
      environmentId,
      l.max_assets,
      l.max_active_ingests,
      l.max_source_bytes,
      l.max_derived_bytes,
    ],
  );
  await db.query(
    "INSERT INTO operator_allocations(tenant_id,revision,limits) VALUES($1,$2,$3) ON CONFLICT(tenant_id) DO UPDATE SET revision=excluded.revision,limits=excluded.limits,updated_at=clock_timestamp()",
    [environmentId, allocation.revision, l],
  );
  await operatorAudit(db, id, environmentId, "allocate", allocation.revision);
  return { revision: allocation.revision, limits: limitsFromRow(l) };
}
