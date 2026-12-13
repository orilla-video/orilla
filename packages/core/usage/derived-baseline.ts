import { pool, transaction } from "../infrastructure/db.js";
import type { Asset } from "../types.js";

type StoredObject = { key: string; bytes: string };
export type DerivedBaseline = {
  assetId: string;
  generation: number;
  sourceKey: string;
  token: string;
  revision: string;
  tenantId: string;
  prefixes: string[];
};

export async function beginDerivedBaseline(
  asset: Pick<Asset, "id" | "generation" | "source_key">,
  token: string,
  prefixes: string[],
): Promise<DerivedBaseline | undefined> {
  const result = await pool.query(
    `SELECT s.revision::text,s.tenant_id FROM asset_storage_state s
     JOIN assets a ON a.id=s.asset_id JOIN video_storage_usage v ON v.asset_id=a.id
     WHERE a.id=$1 AND a.generation=$2 AND a.status IN ('ready','errored')
     AND v.processing_token=$3 AND v.status='scanning'
     AND NOT EXISTS(SELECT 1 FROM storage_write_intents w
       WHERE w.asset_id=a.id AND w.writer_finished_at IS NULL)`,
    [asset.id, asset.generation, token],
  );
  if (!result.rowCount) return;
  if (
    !prefixes.length ||
    prefixes.length > 100 ||
    prefixes.some((p) => !p || !p.endsWith("/"))
  )
    throw Error("Invalid derived inventory scope.");
  return {
    assetId: asset.id,
    generation: asset.generation,
    sourceKey: asset.source_key,
    token,
    revision: result.rows[0].revision,
    tenantId: result.rows[0].tenant_id,
    prefixes,
  };
}

export async function publishDerivedBaseline(
  scope: DerivedBaseline | undefined,
  objects: StoredObject[] | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!scope || !objects) return false;
  if (
    objects.length > 50000 ||
    objects.some(
      (o) =>
        (!scope.prefixes.some((p) => o.key.startsWith(p)) &&
          o.key !== scope.sourceKey) ||
        !/^(0|[1-9][0-9]*)$/.test(o.bytes) ||
        BigInt(o.bytes) > BigInt(Number.MAX_SAFE_INTEGER),
    )
  )
    throw Error("Invalid derived inventory objects.");
  // The scanner deduplicates keys. Conflicting duplicate input cannot initialize coverage.
  if (new Set(objects.map((o) => o.key)).size !== objects.length)
    throw Error("Duplicate derived inventory objects.");
  signal?.throwIfAborted();
  return transaction(async (db) => {
    await db.query("SET LOCAL statement_timeout='2000ms'");
    await db.query("SET LOCAL lock_timeout='250ms'");
    const quota = await db.query(
      "SELECT 1 FROM environment_quotas WHERE tenant_id=$1 FOR UPDATE",
      [scope.tenantId],
    );
    if (!quota.rowCount) return false;
    const claim = await db.query(
      `SELECT 1 FROM video_storage_usage v JOIN assets a ON a.id=v.asset_id
       WHERE a.id=$1 AND a.generation=$2 AND a.source_key IS NOT DISTINCT FROM $4
       AND a.status IN ('ready','errored') AND v.processing_token=$3 AND v.status='scanning'
       FOR UPDATE OF v`,
      [scope.assetId, scope.generation, scope.token, scope.sourceKey],
    );
    if (!claim.rowCount) return false;
    const state = await db.query(
      "SELECT tenant_id,revision::text FROM asset_storage_state WHERE asset_id=$1 FOR UPDATE",
      [scope.assetId],
    );
    if (!state.rowCount || state.rows[0].revision !== scope.revision)
      return false;
    signal?.throwIfAborted();
    const tenant = state.rows[0].tenant_id;
    if (!tenant) return false;
    const order = (
      await db.query("SELECT nextval('storage_write_order')::text n")
    ).rows[0].n;
    await db.query(
      `INSERT INTO storage_object_baselines(asset_id,tenant_id,object_key,bytes,observed_order)
       SELECT $1,$2,o.key,o.bytes::bigint,$4 FROM jsonb_to_recordset($3::jsonb) AS o(key text,bytes text)
       WHERE o.key IS DISTINCT FROM $5 AND NOT is_primary_asset_file(o.key)
       ON CONFLICT(asset_id,object_key) DO UPDATE SET
         bytes=GREATEST(storage_object_baselines.bytes,EXCLUDED.bytes),
         observed_order=EXCLUDED.observed_order`,
      [scope.assetId, tenant, JSON.stringify(objects), order, scope.sourceKey],
    );
    await db.query(
      "UPDATE asset_storage_state SET baseline_at=COALESCE(baseline_at,clock_timestamp()) WHERE asset_id=$1",
      [scope.assetId],
    );
    signal?.throwIfAborted();
    return true;
  });
}
