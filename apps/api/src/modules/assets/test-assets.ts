import { transaction } from "../../../../../packages/core/infrastructure/db.js";
/** Reuse ordinary cleanup and its generation/lease fences; do not delete live media here. */
export async function expireTestAssets(): Promise<number> {
  return transaction(async (db) => {
    const due =
      await db.query(`SELECT id,generation FROM assets WHERE test_expires_at<=now()
   AND status NOT IN ('deleting','deleted') ORDER BY test_expires_at,id LIMIT 25 FOR UPDATE SKIP LOCKED`);
    for (const asset of due.rows) {
      const generation = asset.generation + 1;
      await db.query(
        "UPDATE assets SET status='deleting',generation=$2 WHERE id=$1",
        [asset.id, generation],
      );
      await db.query(
        "INSERT INTO job_outbox(kind,asset_id,generation) VALUES('cleanup',$1,$2) ON CONFLICT DO NOTHING",
        [asset.id, generation],
      );
    }
    return due.rowCount ?? 0;
  });
}
