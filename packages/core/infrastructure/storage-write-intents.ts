import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { transaction } from "./db.js";

const namespace =
  /^assets\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\//;
export function isDerivedStorageLimit(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "P7504";
}
export type AssetPrefixCleanup = {
  assetId: string;
  prefix: string;
  fence: string;
};
async function bounded<T>(
  fn: (db: PoolClient) => Promise<T>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  return transaction(async (db) => {
    await db.query("SET LOCAL statement_timeout='2000ms'");
    await db.query("SET LOCAL lock_timeout='250ms'");
    signal?.throwIfAborted();
    const result = await fn(db);
    signal?.throwIfAborted();
    return result;
  });
}
export async function beginAssetFileWrite(
  key: string,
  bytes: number,
  signal?: AbortSignal,
) {
  const assetId = namespace.exec(key)?.[1];
  if (!assetId) return;
  if (!Number.isSafeInteger(bytes) || bytes < 0)
    throw Error("Invalid storage write size.");
  return bounded(async (db) => {
    const id = randomUUID();
    const result = await db.query(
      `INSERT INTO storage_write_intents(id,asset_id,tenant_id,object_key,bytes)
       SELECT $1,id,tenant_id,$3,$4 FROM assets WHERE id=$2 RETURNING id`,
      [id, assetId, key, bytes],
    );
    if (!result.rowCount) throw Error("Storage write owner unavailable.");
    return id;
  }, signal);
}
export async function finishAssetFileWrite(id: string | undefined) {
  if (!id) return;
  await bounded(async (db) => {
    const result = await db.query(
      `UPDATE storage_write_intents SET
       writer_finished_at=COALESCE(writer_finished_at,clock_timestamp()),
       writer_finished_order=COALESCE(writer_finished_order,nextval('storage_write_order'))
       WHERE id=$1`,
      [id],
    );
    if (!result.rowCount) throw Error("Storage write receipt unavailable.");
  });
}
export async function beginAssetPrefixCleanup(
  prefix: string,
  signal?: AbortSignal,
): Promise<AssetPrefixCleanup | undefined> {
  const assetId = namespace.exec(prefix)?.[1];
  if (!assetId) return;
  return bounded(async (db) => {
    await db.query(
      "UPDATE asset_storage_state SET revision=revision+1 WHERE asset_id=$1",
      [assetId],
    );
    // Sequence order establishes causality even if the database wall clock steps.
    const { fence } = (
      await db.query("SELECT nextval('storage_write_order')::text AS fence")
    ).rows[0];
    return { assetId, prefix, fence };
  }, signal);
}
export async function finishAssetPrefixCleanup(
  scope: AssetPrefixCleanup | undefined,
  signal?: AbortSignal,
) {
  if (!scope) return;
  for (let batch = 0; batch < 10; batch++) {
    const count = await bounded(async (db) => {
      // Baseline publication locks state before object rows. Keep that order
      // even when this batch contains only baseline objects and no receipts.
      await db.query(
        "UPDATE asset_storage_state SET revision=revision+1 WHERE asset_id=$1",
        [scope.assetId],
      );
      const result = await db.query(
        `WITH candidates AS (
         SELECT id FROM storage_write_intents WHERE asset_id=$1 AND starts_with(object_key,$2)
          AND cleaned_at IS NULL AND writer_finished_order<=$3
         ORDER BY id LIMIT 1000 FOR UPDATE SKIP LOCKED
        ) UPDATE storage_write_intents w SET cleaned_at=GREATEST(clock_timestamp(),w.writer_finished_at)
          FROM candidates c WHERE w.id=c.id`,
        [scope.assetId, scope.prefix, scope.fence],
      );
      const baseline = await db.query(
        `WITH candidates AS (
          SELECT asset_id,object_key FROM storage_object_baselines
          WHERE asset_id=$1 AND starts_with(object_key,$2) AND observed_order<=$3
          ORDER BY object_key LIMIT 1000 FOR UPDATE SKIP LOCKED
        ) DELETE FROM storage_object_baselines b USING candidates c
          WHERE b.asset_id=c.asset_id AND b.object_key=c.object_key`,
        [scope.assetId, scope.prefix, scope.fence],
      );
      return (result.rowCount ?? 0) + (baseline.rowCount ?? 0);
    }, signal);
    if (count < 1000 || batch === 9) {
      const remaining = await bounded(
        async (db) =>
          (
            await db.query(
              `SELECT EXISTS(SELECT 1 FROM storage_write_intents WHERE asset_id=$1
         AND starts_with(object_key,$2) AND cleaned_at IS NULL AND writer_finished_order<=$3)
         OR EXISTS(SELECT 1 FROM storage_object_baselines WHERE asset_id=$1
         AND starts_with(object_key,$2) AND observed_order<=$3) AS pending`,
              [scope.assetId, scope.prefix, scope.fence],
            )
          ).rows[0].pending,
        signal,
      );
      if (remaining) throw Error("Storage accounting cleanup incomplete.");
      return;
    }
  }
  // Each committed batch remains acknowledged if the next cleanup must retry.
  throw Error("Storage accounting cleanup incomplete.");
}
