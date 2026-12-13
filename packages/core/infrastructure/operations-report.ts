import type { PoolClient } from "pg";
import { videoWorkerQueues } from "./queue-names.js";
import {
  inspectStorageOperations,
  type StorageObservation,
} from "./storage-operations.js";
import {
  inspectStorageRecoveryOperations,
  type StorageRecoveryObservation,
} from "./storage-recovery-operations.js";

export type OperationsReason =
  | "INVALID_ARGUMENT"
  | "BROKER_NOT_INITIALIZED"
  | "BROKER_SCHEMA_UNSUPPORTED"
  | "APPLICATION_SCHEMA_UNAVAILABLE"
  | "ACCESS_DENIED"
  | "OBSERVATION_BUSY"
  | "OBSERVATION_TIMEOUT"
  | "OBSERVATION_FAILED"
  | "DATABASE_UNAVAILABLE"
  | "CONFIGURATION_UNAVAILABLE";
export type OperationsSignal = {
  code: string;
  queue?: string;
  kind?: string;
  service?: string;
};
export interface QueueObservation {
  name: string;
  registered: boolean;
  queued: string;
  ready: string;
  deferred: string;
  blocked: string;
  active: string;
  failed: string;
  completed: string;
  cancelled: string;
  total: string;
  expired_active_leases: string;
  oldest_ready_seconds: number | null;
  oldest_active_seconds: number | null;
}
export interface DeliveryObservation {
  kind: string;
  outstanding: string;
  ready_by_schedule: string;
  scheduled: string;
  leased: string;
  expired_leases: string;
  exhausted: string;
  terminal_failed: string;
  oldest_ready_seconds: number | null;
}
export interface OperationsSnapshot {
  version: 1;
  collection_status: "complete";
  observed_at: string;
  broker_schema: number;
  max_wait_seconds: number;
  broker_instances: { live: string; quiet: string; stopped: string };
  queues: QueueObservation[];
  outboxes: Array<{ name: string; pending: string }>;
  deliveries: DeliveryObservation[];
  storage: StorageObservation;
  storage_recovery?: StorageRecoveryObservation;
  signals: OperationsSignal[];
  worker_progress:
    | { scope: "not_observed" }
    | { scope: "local"; service: "video" | "webhooks"; ready: boolean };
}
export type OperationsReport =
  | OperationsSnapshot
  | { version: 1; collection_status: "unavailable"; reason: OperationsReason };
export const unavailableOperations = (
  reason: OperationsReason,
): OperationsReport => ({
  version: 1,
  collection_status: "unavailable",
  reason,
});

const deliveryPolicies = [
  {
    kind: "webhooks",
    table: "webhook_deliveries",
    outstanding: "d.delivered_at IS NULL",
    retryable: "d.attempts<12",
    exhausted: "d.attempts>=12",
    terminalFailed: "false",
    lease: "d.next_attempt_at",
    leasePresent: "d.attempt_token IS NOT NULL",
  },
  {
    kind: "password_recovery",
    table: "dashboard_password_resets",
    outstanding:
      "d.sent_at IS NULL AND d.consumed_at IS NULL AND d.expires_at>$1",
    retryable: "d.attempts<5 AND d.failed_at IS NULL",
    exhausted: "d.attempts>=5",
    terminalFailed: "d.failed_at IS NOT NULL AND d.attempts<5",
    lease: "d.lease_until",
    leasePresent: "d.lease_until IS NOT NULL",
  },
  {
    kind: "incident_channels",
    table: "data_channel_deliveries",
    outstanding: "d.delivered_at IS NULL AND d.cancelled_at IS NULL",
    retryable: "d.attempts<12",
    exhausted: "d.attempts>=12",
    terminalFailed: "false",
    lease: "d.lease_until",
    leasePresent: "d.lease_until IS NOT NULL",
  },
] as const;
const outboxes = [
  "job_outbox",
  "rendition_outbox",
  "track_outbox",
  "master_outbox",
  "legacy_mp4_outbox",
] as const;
// Tested against the installed pg-boss 12.37.1 schema. Never guess after upgrades.
const BROKER_SCHEMA = 45;

/** Owns a read-only transaction on an otherwise idle client; never starts pg-boss. */
export async function inspectOperations(
  db: Pick<PoolClient, "query">,
  { maxWaitSeconds = 300 }: { maxWaitSeconds?: number } = {},
): Promise<OperationsReport> {
  if (
    !Number.isSafeInteger(maxWaitSeconds) ||
    maxWaitSeconds < 0 ||
    maxWaitSeconds > 86400
  )
    return unavailableOperations("INVALID_ARGUMENT");
  let stage: "broker" | "application" = "broker";
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.query(
      "SET LOCAL statement_timeout='2000ms'; SET LOCAL lock_timeout='250ms'; SET LOCAL idle_in_transaction_session_timeout='5000ms'",
    );
    const { rows: versions } = await db.query<{
      version: number;
      observed_at: Date;
    }>(
      "SELECT version,transaction_timestamp() AS observed_at FROM pgboss.version",
    );
    if (versions.length !== 1 || versions[0].version !== BROKER_SCHEMA) {
      await db.query("ROLLBACK");
      return unavailableOperations("BROKER_SCHEMA_UNSUPPORTED");
    }
    const instant = versions[0].observed_at;
    const ready =
      "state IN ('created','retry') AND NOT blocked AND start_after<=$2";
    const { rows: queues } = await db.query<QueueObservation>(
      `WITH counts AS (
        SELECT name,
        count(*) FILTER(WHERE state IN ('created','retry'))::text AS queued,
        count(*) FILTER(WHERE ${ready})::text AS ready,
        count(*) FILTER(WHERE state IN ('created','retry') AND NOT blocked AND start_after>$2)::text AS deferred,
        count(*) FILTER(WHERE state IN ('created','retry') AND blocked)::text AS blocked,
        count(*) FILTER(WHERE state='active')::text AS active,
        count(*) FILTER(WHERE state='failed')::text AS failed,
        count(*) FILTER(WHERE state='completed')::text AS completed,
        count(*) FILTER(WHERE state='cancelled')::text AS cancelled,
        count(*)::text AS total,
        count(*) FILTER(WHERE state='active' AND (started_on+expire_seconds*interval '1 second'<$2
          OR (heartbeat_seconds IS NOT NULL AND heartbeat_on+heartbeat_seconds*interval '1 second'<$2)))::text AS expired_active_leases,
        CASE WHEN count(*) FILTER(WHERE ${ready})>0 THEN
          GREATEST(0,extract(epoch FROM($2-min(GREATEST(created_on,start_after)) FILTER(WHERE ${ready}))))::float8 END AS oldest_ready_seconds,
        extract(epoch FROM($2-min(started_on) FILTER(WHERE state='active')))::float8 AS oldest_active_seconds
        FROM pgboss.job WHERE name=ANY($1::text[]) GROUP BY name
      ) SELECT expected.name,q.name IS NOT NULL AS registered,
      ${["queued", "ready", "deferred", "blocked", "active", "failed", "completed", "cancelled", "total", "expired_active_leases"].map((field) => `COALESCE(c.${field},'0') AS ${field}`).join(",")},
      c.oldest_ready_seconds,c.oldest_active_seconds
      FROM unnest($1::text[]) WITH ORDINALITY expected(name,position)
      LEFT JOIN pgboss.queue q ON q.name=expected.name LEFT JOIN counts c ON c.name=expected.name ORDER BY expected.position`,
      [[...videoWorkerQueues], instant],
    );
    const { rows: instances } = await db.query<{
      live: string;
      quiet: string;
      stopped: string;
    }>(
      `SELECT count(*) FILTER(WHERE stopped_on IS NULL AND heartbeat_seconds>0 AND heartbeat_on>=$1::timestamptz-heartbeat_seconds*3*interval '1 second' AND heartbeat_on<=$1+interval '5 seconds')::text AS live,
       count(*) FILTER(WHERE stopped_on IS NULL AND (heartbeat_seconds<=0 OR heartbeat_on<$1-heartbeat_seconds*3*interval '1 second' OR heartbeat_on>$1+interval '5 seconds'))::text AS quiet,
       count(*) FILTER(WHERE stopped_on IS NOT NULL)::text AS stopped FROM pgboss.instance`,
      [instant],
    );
    stage = "application";
    const { rows: dispatch } = await db.query<{
      name: string;
      pending: string;
    }>(
      outboxes
        .map(
          (name) =>
            `SELECT '${name}'::text AS name,count(*)::text AS pending FROM ${name} WHERE sent_at IS NULL`,
        )
        .join(" UNION ALL "),
    );
    const deliveries: DeliveryObservation[] = [];
    for (const policy of deliveryPolicies) {
      const leased = `(${policy.leasePresent} AND ${policy.lease}>$1)`;
      const due = `(${policy.retryable}) AND NOT ${leased} AND d.next_attempt_at<=$1`;
      const { rows } = await db.query<DeliveryObservation>(
        `SELECT '${policy.kind}'::text AS kind,count(*)::text AS outstanding,
         count(*) FILTER(WHERE ${due})::text AS ready_by_schedule,
         count(*) FILTER(WHERE (${policy.retryable}) AND NOT ${leased} AND d.next_attempt_at>$1)::text AS scheduled,
         count(*) FILTER(WHERE ${leased})::text AS leased,
         count(*) FILTER(WHERE ${policy.leasePresent} AND ${policy.lease}<=$1)::text AS expired_leases,
         count(*) FILTER(WHERE (${policy.exhausted}) AND NOT ${leased})::text AS exhausted,
         count(*) FILTER(WHERE (${policy.terminalFailed}) AND NOT ${leased})::text AS terminal_failed,
         CASE WHEN count(*) FILTER(WHERE ${due})>0 THEN GREATEST(0,extract(epoch FROM($1-min(d.next_attempt_at) FILTER(WHERE ${due}))))::float8 END AS oldest_ready_seconds
         FROM ${policy.table} d WHERE ${policy.outstanding}`,
        [instant],
      );
      deliveries.push(rows[0]);
    }
    const storage = await inspectStorageOperations(db, instant);
    const storage_recovery = await inspectStorageRecoveryOperations(
      db,
      instant,
    );
    await db.query("COMMIT");
    const signals: OperationsSignal[] = [];
    if (storage_recovery.collection_status === "unavailable")
      signals.push({ code: "STORAGE_RECOVERY_OBSERVATION_UNAVAILABLE" });
    else if (
      storage_recovery.oldest_multipart_due_seconds !== null &&
      storage_recovery.oldest_multipart_due_seconds >= maxWaitSeconds
    )
      signals.push({ code: "MULTIPART_CLEANUP_CHECK_DELAYED" });
    if (storage.collection_status === "unavailable")
      signals.push({ code: "STORAGE_OBSERVATION_UNAVAILABLE" });
    else if (
      storage.oldest_measurement_seconds !== null &&
      storage.oldest_measurement_seconds > 1200
    )
      signals.push({ code: "STORAGE_MEASUREMENT_OLD" });
    for (const queue of queues) {
      if (!queue.registered)
        signals.push({ code: "QUEUE_NOT_REGISTERED", queue: queue.name });
      if (
        queue.oldest_ready_seconds !== null &&
        queue.oldest_ready_seconds >= maxWaitSeconds
      )
        signals.push({ code: "READY_WAIT_EXCEEDED", queue: queue.name });
      if (BigInt(queue.expired_active_leases) > 0n)
        signals.push({ code: "ACTIVE_LEASE_EXPIRED", queue: queue.name });
    }
    if (instances[0].live === "0")
      signals.push({ code: "NO_LIVE_BROKER_INSTANCE" });
    for (const delivery of deliveries) {
      if (
        delivery.oldest_ready_seconds !== null &&
        delivery.oldest_ready_seconds >= maxWaitSeconds
      )
        signals.push({ code: "DELIVERY_WAIT_EXCEEDED", kind: delivery.kind });
      if (BigInt(delivery.exhausted) > 0n)
        signals.push({
          code: "DELIVERY_RETRIES_EXHAUSTED",
          kind: delivery.kind,
        });
      if (BigInt(delivery.terminal_failed) > 0n)
        signals.push({
          code: "DELIVERY_TERMINAL_FAILURE",
          kind: delivery.kind,
        });
    }
    return {
      version: 1,
      collection_status: "complete",
      observed_at: instant.toISOString(),
      broker_schema: BROKER_SCHEMA,
      max_wait_seconds: maxWaitSeconds,
      broker_instances: instances[0],
      queues,
      outboxes: dispatch,
      deliveries,
      storage,
      storage_recovery,
      signals,
      worker_progress: { scope: "not_observed" },
    };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    const code = (error as { code?: string })?.code;
    return unavailableOperations(
      code === "42P01" || code === "3F000"
        ? stage === "broker"
          ? "BROKER_NOT_INITIALIZED"
          : "APPLICATION_SCHEMA_UNAVAILABLE"
        : code === "42501"
          ? "ACCESS_DENIED"
          : code === "55P03"
            ? "OBSERVATION_BUSY"
            : code === "57014"
              ? "OBSERVATION_TIMEOUT"
              : "OBSERVATION_FAILED",
    );
  }
}
