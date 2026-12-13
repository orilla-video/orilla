import type { PoolClient } from "pg";
import { config } from "../infrastructure/config.js";

// These identifiers and predicates are fixed application policy, never input SQL.
const policies = [
  {
    table: "job_outbox",
    parent: "assets",
    key: "asset_id",
    render: "encode",
    cleanup: "cleanup",
    terminal: "'ready','errored','deleted'",
  },
  {
    table: "rendition_outbox",
    parent: "static_renditions",
    key: "rendition_id",
    render: "static-render",
    cleanup: "static-cleanup",
    terminal: "'ready','skipped','errored','deleted'",
  },
  {
    table: "track_outbox",
    parent: "text_tracks",
    key: "track_id",
    render: "track-ingest",
    cleanup: "track-cleanup",
    terminal: "'ready','errored','deleted'",
  },
  {
    table: "master_outbox",
    parent: "master_exports",
    key: "export_id",
    render: "master-render",
    cleanup: "master-cleanup",
    terminal: "'ready','errored','deleted'",
  },
  {
    table: "legacy_mp4_outbox",
    parent: "legacy_mp4_exports",
    key: "asset_id",
    render: "legacy-mp4-render",
    cleanup: "legacy-mp4-cleanup",
    terminal: "'ready','errored','disabled'",
  },
] as const;

const attemptPolicies = [
  {
    table: "legacy_mp4_attempts",
    parent: "legacy_mp4_exports",
    key: "asset_id",
    parentKey: "asset_id",
    eligibility: "t.generation<=m.generation",
  },
  {
    table: "track_attempts",
    parent: "text_tracks",
    key: "track_id",
    parentKey: "id",
    eligibility: `t.generation<=m.generation
      AND (m.source_key IS NULL OR NOT starts_with(m.source_key,t.output_prefix||'/'))
      AND NOT EXISTS(SELECT 1 FROM text_tracks child JOIN assets child_asset ON child_asset.id=child.asset_id
        WHERE child.source_track_id=m.id AND child.status='preparing' AND child_asset.status IN ('processing','ready'))`,
  },
  {
    table: "audio_presentation_attempts",
    parent: "audio_presentations",
    key: "asset_id",
    parentKey: "asset_id",
    eligibility:
      "t.asset_generation<=m.asset_generation AND t.asset_generation<=a.generation",
  },
  {
    table: "static_attempts",
    parent: "static_renditions",
    key: "rendition_id",
    parentKey: "id",
    eligibility: "t.generation<=m.generation",
  },
  {
    table: "master_attempts",
    parent: "master_exports",
    key: "export_id",
    parentKey: "id",
    eligibility: "t.generation<=m.generation",
  },
  {
    table: "image_attempts",
    parent: "image_cache",
    key: "image_id",
    parentKey: "id",
    eligibility: "t.generation<=m.generation AND t.generation<=a.generation",
  },
] as const;

/** Caller owns the transaction. Receipts still used for recovery are not history. */
export async function pruneMediaHistory(
  db: Pick<PoolClient, "query">,
  {
    now = Date.now(),
    retentionDays = config.mediaHistoryRetentionDays,
    limit = 100,
  }: { now?: number; retentionDays?: number; limit?: number } = {},
) {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isFinite(new Date(now).getTime()) ||
    !Number.isInteger(retentionDays) ||
    retentionDays < 0 ||
    retentionDays > 3650 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000
  )
    throw Error("Invalid media history maintenance bounds.");
  const deleted = {
    asset_events: 0,
    job_outbox: 0,
    rendition_outbox: 0,
    track_outbox: 0,
    master_outbox: 0,
    legacy_mp4_outbox: 0,
    upload_chunks: 0,
    legacy_mp4_attempts: 0,
    track_attempts: 0,
    audio_presentation_attempts: 0,
    static_attempts: 0,
    master_attempts: 0,
    image_attempts: 0,
    data_view_export_files: 0,
    storage_write_intents: 0,
  };
  if (retentionDays === 0) return deleted;
  const cutoff = new Date(Math.max(0, now - retentionDays * 86400000));
  await db.query("SET LOCAL statement_timeout='2000ms'");
  await db.query("SET LOCAL lock_timeout='250ms'");

  for (const policy of policies) {
    const native = policy.table === "job_outbox";
    const parentKey = policy.table === "legacy_mp4_outbox" ? "asset_id" : "id";
    const assetJoin = native ? "" : "JOIN assets a ON a.id=p.asset_id";
    const assetStatus = native ? "p.status" : "a.status";
    const eligibility = (date: string) => `o.generation<=p.generation AND (
      (o.kind='${policy.render}' AND (o.generation<p.generation OR
        (o.generation=p.generation AND p.status IN (${policy.terminal}) AND p.processing_token IS NULL)))
      OR (o.kind='${policy.cleanup}' AND (${assetStatus}='deleted' ${native ? "" : policy.table === "legacy_mp4_outbox" ? `OR o.completed_at<${date}` : "OR p.status='deleted'"})))`;
    const from = `${policy.parent} p JOIN ${policy.table} o ON o.${policy.key}=p.${parentKey} ${assetJoin}`;
    // Parent-first locks match publication/retry. Dispatch owns only its receipt,
    // so lock receipts separately with SKIP LOCKED and recheck its latest sent_at.
    const candidates = await db.query(
      `SELECT o.id FROM ${from} WHERE o.sent_at<$1 AND ${eligibility("$1")}
       ORDER BY o.sent_at,o.id LIMIT $2 FOR UPDATE OF ${native ? "p" : "a,p"} SKIP LOCKED`,
      [cutoff, limit],
    );
    const locked = await db.query(
      `SELECT o.id FROM ${from} WHERE o.id=ANY($1::bigint[]) AND o.sent_at<$2 AND ${eligibility("$2")}
       ORDER BY o.id FOR UPDATE OF o SKIP LOCKED`,
      [candidates.rows.map((row) => row.id), cutoff],
    );
    const removed = await db.query(
      `DELETE FROM ${policy.table} WHERE id=ANY($1::bigint[]) AND sent_at<$2`,
      [locked.rows.map((row) => row.id), cutoff],
    );
    deleted[policy.table] = removed.rowCount ?? 0;
  }

  const events = await db.query(
    `SELECT e.id FROM assets p JOIN asset_events e ON e.asset_id=p.id
     WHERE e.created_at<$1 AND (e.generation<p.generation OR
       (e.generation=p.generation AND p.status IN ('ready','errored','deleted')))
     ORDER BY e.created_at,e.id LIMIT $2 FOR UPDATE OF p,e SKIP LOCKED`,
    [cutoff, limit],
  );
  const removed = await db.query(
    "DELETE FROM asset_events WHERE id=ANY($1::bigint[]) AND created_at<$2",
    [events.rows.map((row) => row.id), cutoff],
  );
  deleted.asset_events = removed.rowCount ?? 0;

  // Ingress and finalization lock the upload parent. Preserve replay hashes until
  // both its capability and acknowledged object cleanup are outside retention.
  const uploadEligibility = `u.status IN ('asset_created','cancelled','timed_out','errored')
    AND u.cleaned_at<$1 AND u.expires_at<$1 AND u.digests_pruned_at IS NULL`;
  const uploads = await db.query<{ id: string }>(
    `SELECT u.id FROM direct_uploads u WHERE ${uploadEligibility}
     ORDER BY u.cleaned_at,u.id LIMIT $2 FOR UPDATE OF u SKIP LOCKED`,
    [cutoff, limit],
  );
  // Fresh snapshot after parent locks, with a row budget rather than an upload
  // budget: one large source must not expand a pass into thousands of deletions.
  const chunks = await db.query(
    `WITH candidates AS (
      SELECT c.upload_id,c.start_byte FROM upload_chunks c
      JOIN direct_uploads u ON u.id=c.upload_id
      WHERE ${uploadEligibility} AND u.id=ANY($2::uuid[])
      ORDER BY u.cleaned_at,u.id,c.start_byte LIMIT $3 FOR UPDATE OF c SKIP LOCKED
    ) DELETE FROM upload_chunks c USING candidates d
      WHERE c.upload_id=d.upload_id AND c.start_byte=d.start_byte`,
    [cutoff, uploads.rows.map((row) => row.id), limit],
  );
  deleted.upload_chunks = chunks.rowCount ?? 0;
  // Remove finished/empty sessions from the pending index. Otherwise a retained
  // lifetime of empty parents would be scanned again on every maintenance pass.
  await db.query(
    `UPDATE direct_uploads u SET digests_pruned_at=clock_timestamp()
     WHERE ${uploadEligibility} AND u.id=ANY($2::uuid[])
     AND NOT EXISTS(SELECT 1 FROM upload_chunks c WHERE c.upload_id=u.id)`,
    [cutoff, uploads.rows.map((row) => row.id)],
  );

  // Age alone cannot retire a suspended writer. Only an explicit writer receipt
  // followed by acknowledged cleanup makes its obsolete intent disposable.
  const attemptEligibility = `t.writer_finished_at<$1 AND t.cleaned_at<$1
    AND t.cleaned_at>=t.writer_finished_at
    AND t.token IS DISTINCT FROM m.processing_token
    AND t.output_prefix IS DISTINCT FROM m.output_prefix`;
  // Include child locks in selection: a locked oldest attempt must not consume
  // the row budget before SKIP LOCKED can select later available work.
  for (const policy of attemptPolicies) {
    const retired = await db.query(
      `WITH candidates AS (
      SELECT t.token FROM assets a JOIN ${policy.parent} m ON m.asset_id=a.id
      JOIN ${policy.table} t ON t.${policy.key}=m.${policy.parentKey}
      WHERE ${attemptEligibility} AND (${policy.eligibility})
      ORDER BY t.cleaned_at,t.token LIMIT $2 FOR UPDATE OF a,m,t SKIP LOCKED
    ) DELETE FROM ${policy.table} t USING candidates c WHERE t.token=c.token`,
      [cutoff, limit],
    );
    deleted[policy.table] = retired.rowCount ?? 0;
  }
  // Daily Data exports own immutable keys independently of their day/tenant.
  // Keep published/processing references and unknown writers, including orphans.
  const exportEligibility = `f.status='obsolete' AND f.retire_at<$1
    AND f.writer_finished_at<$1 AND f.cleaned_at<$1
    AND f.cleaned_at>=f.writer_finished_at AND f.purge_after<=$3
    AND NOT EXISTS(SELECT 1 FROM data_view_exports live
      WHERE live.published_file_id=f.id OR live.processing_token=f.id)`;
  // Attached files lock their day first, matching publication. Orphans have no
  // day to lock: deletion of the parent already cleared their foreign key.
  for (const attached of [true, false]) {
    const remaining = limit - deleted.data_view_export_files;
    if (!remaining) break;
    const from = attached
      ? "data_view_exports e JOIN data_view_export_files f ON f.export_id=e.id"
      : "data_view_export_files f";
    const state = attached
      ? "f.generation<=e.requested_generation"
      : "f.export_id IS NULL";
    const candidates = await db.query(
      `SELECT f.id FROM ${from} WHERE ${exportEligibility} AND ${state}
       ORDER BY f.cleaned_at,f.id LIMIT $2 FOR UPDATE OF ${attached ? "e,f" : "f"} SKIP LOCKED`,
      [cutoff, remaining, new Date(now)],
    );
    const retired = await db.query(
      `DELETE FROM data_view_export_files f WHERE f.id=ANY($2::uuid[])
       AND ${exportEligibility}`,
      [cutoff, candidates.rows.map((row) => row.id), new Date(now)],
    );
    deleted.data_view_export_files += retired.rowCount ?? 0;
  }
  const writes = await db.query(
    `WITH candidates AS (
      SELECT id FROM storage_write_intents WHERE writer_finished_at<$1 AND cleaned_at<$1
      AND cleaned_at>=writer_finished_at ORDER BY cleaned_at,id LIMIT $2 FOR UPDATE SKIP LOCKED
    ) DELETE FROM storage_write_intents w USING candidates c WHERE w.id=c.id`,
    [cutoff, limit],
  );
  deleted.storage_write_intents = writes.rowCount ?? 0;
  return deleted;
}
