import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import {
  boss,
  queueDatabase,
} from "../../../../../packages/core/infrastructure/queue.js";

const policies = [
  {
    kind: "cleanup",
    table: "job_outbox",
    key: "asset_id",
    parent: "assets",
    payload: "assetId",
    needed: "p.status='deleting' AND o.generation=p.generation",
  },
  {
    kind: "static-cleanup",
    table: "rendition_outbox",
    key: "rendition_id",
    parent: "static_renditions",
    payload: "renditionId",
    needed:
      "p.status='deleting' AND o.generation=p.generation AND a.status<>'deleted'",
  },
  {
    kind: "track-cleanup",
    table: "track_outbox",
    key: "track_id",
    parent: "text_tracks",
    payload: "trackId",
    needed:
      "p.status='deleting' AND o.generation=p.generation AND a.status<>'deleted'",
  },
  {
    kind: "master-cleanup",
    table: "master_outbox",
    key: "export_id",
    parent: "master_exports",
    payload: "exportId",
    needed:
      "p.status='deleting' AND o.generation=p.generation AND a.status<>'deleted'",
  },
  {
    kind: "legacy-mp4-cleanup",
    table: "legacy_mp4_outbox",
    key: "asset_id",
    parent: "legacy_mp4_exports",
    payload: "assetId",
    needed:
      "a.status<>'deleted' AND o.completed_at IS NULL AND (o.generation<p.generation OR (o.generation=p.generation AND p.mode='none'))",
  },
] as const;

/** Broker history may expire; resource deletion intent remains durable in its outbox. */
export async function reconcileCleanupJobs({
  limit = 20,
}: { limit?: number } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw Error("Invalid cleanup recovery batch size.");
  const recovered = {
    cleanup: 0,
    "static-cleanup": 0,
    "track-cleanup": 0,
    "master-cleanup": 0,
    "legacy-mp4-cleanup": 0,
  };
  for (const policy of policies) {
    recovered[policy.kind] = await transaction(async (db) => {
      await db.query(
        "SET LOCAL statement_timeout='2000ms'; SET LOCAL lock_timeout='250ms'",
      );
      const native = policy.kind === "cleanup",
        legacy = policy.kind === "legacy-mp4-cleanup";
      const parentKey = legacy ? "asset_id" : "id";
      const from = `${policy.parent} p JOIN ${policy.table} o ON o.${policy.key}=p.${parentKey} ${native ? "" : "JOIN assets a ON a.id=p.asset_id"}`;
      const needed = `o.kind='${policy.kind}' AND o.sent_at<statement_timestamp()-interval '5 minutes' AND ${policy.needed}`;
      const candidates = await db.query(
        `SELECT o.id FROM ${from} WHERE ${needed}
         ORDER BY o.cleanup_checked_at NULLS FIRST,o.id LIMIT $1 FOR UPDATE OF ${native ? "p" : "a,p"} SKIP LOCKED`,
        [limit],
      );
      // A fresh snapshot and receipt lock protect a dispatch or acknowledgement
      // that committed after candidate selection. Parents remain locked meanwhile.
      const rows = await db.query<{
        id: string;
        owner: string;
        generation: number;
        queue_job_id: string | null;
      }>(
        `SELECT o.id,o.${policy.key} AS owner,o.generation,o.queue_job_id FROM ${from}
         WHERE o.id=ANY($1::bigint[]) AND ${needed} ORDER BY o.id FOR UPDATE OF o SKIP LOCKED`,
        [candidates.rows.map((row) => row.id)],
      );
      let count = 0;
      for (const row of rows.rows) {
        const job = row.queue_job_id
          ? await boss.getJobById<Record<string, unknown>>(
              policy.kind,
              row.queue_job_id,
              { db: queueDatabase(db) },
            )
          : null;
        const present =
          job &&
          ["created", "retry", "active"].includes(job.state) &&
          job.data?.[policy.payload] === row.owner &&
          job.data?.generation === row.generation;
        await db.query(
          `UPDATE ${policy.table} SET cleanup_checked_at=clock_timestamp(),sent_at=CASE WHEN $2 THEN sent_at ELSE NULL END,
           queue_job_id=CASE WHEN $2 THEN queue_job_id ELSE NULL END WHERE id=$1`,
          [row.id, Boolean(present)],
        );
        if (!present) count++;
      }
      return count;
    });
  }
  return recovered;
}
