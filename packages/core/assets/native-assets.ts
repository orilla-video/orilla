import type { PoolClient } from "pg";
import { transaction } from "../infrastructure/db.js";
/** Adopt only stored active assets. Does not create playback IDs, lifecycle events or media work. */
export async function adoptNativeAsset(
  db: PoolClient,
  id: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE assets a SET mux_managed=true,
  compat_settings=(CASE WHEN jsonb_typeof(a.compat_settings)='object' THEN a.compat_settings ELSE '{}'::jsonb END)||
   jsonb_build_object('meta',(CASE WHEN jsonb_typeof(a.compat_settings->'meta')='object' THEN a.compat_settings->'meta' ELSE '{}'::jsonb END)||
    jsonb_build_object('title',CASE WHEN jsonb_typeof(a.compat_settings->'meta'->'title')='string' THEN a.compat_settings->'meta'->'title' ELSE to_jsonb(a.title) END)),
  input_info=CASE WHEN input_info IS NULL AND source_url IS NOT NULL THEN jsonb_build_array(jsonb_build_object('settings',jsonb_build_object('url',source_url))) ELSE input_info END
  WHERE a.id=$1 AND NOT a.mux_managed AND a.status IN ('processing','ready','errored') RETURNING a.id`,
    [id],
  );
  return Boolean(result.rowCount);
}
/** Skip busy parents; periodic reconciliation retries them, including older in-flight completions. */
export async function backfillNativeAssets(
  tenant?: string,
  limit = 100,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Invalid asset backfill batch size.");
  return transaction(async (db) => {
    const rows = await db.query(
      `SELECT id FROM assets WHERE NOT mux_managed AND status IN ('processing','ready','errored')
   AND ($1::uuid IS NULL OR tenant_id=$1) ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [tenant ?? null, limit],
    );
    let count = 0;
    for (const row of rows.rows)
      if (await adoptNativeAsset(db, row.id)) count++;
    return count;
  });
}
