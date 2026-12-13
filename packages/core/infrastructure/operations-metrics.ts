import { createPrivateMetricsServer } from "./private-metrics-server.js";
import { formatStorageMetrics } from "./storage-metrics.js";
import { formatStorageRecoveryMetrics } from "./storage-recovery-metrics.js";
import { videoWorkerQueues } from "./queue-names.js";
import { type OperationsReport } from "./operations-report.js";

const outboxes = [
  "job_outbox",
  "rendition_outbox",
  "track_outbox",
  "master_outbox",
  "legacy_mp4_outbox",
];
const deliveries = ["webhooks", "password_recovery", "incident_channels"];
const reasons = new Set([
  "INVALID_ARGUMENT",
  "BROKER_NOT_INITIALIZED",
  "BROKER_SCHEMA_UNSUPPORTED",
  "APPLICATION_SCHEMA_UNAVAILABLE",
  "ACCESS_DENIED",
  "OBSERVATION_BUSY",
  "OBSERVATION_TIMEOUT",
  "OBSERVATION_FAILED",
  "DATABASE_UNAVAILABLE",
  "CONFIGURATION_UNAVAILABLE",
]);
function unavailable(reason: string) {
  const safe = reasons.has(reason) ? reason : "OBSERVATION_FAILED";
  return (
    "# HELP orilla_operations_collection_success Whether the database snapshot is available.\n# TYPE orilla_operations_collection_success gauge\norilla_operations_collection_success 0\n" +
    '# HELP orilla_operations_collection_error Current fixed observation failure reason.\n# TYPE orilla_operations_collection_error gauge\norilla_operations_collection_error{reason="' +
    safe +
    '"} 1\n'
  );
}
function inventory(names: string[], expected: readonly string[]) {
  if (
    names.length !== expected.length ||
    new Set(names).size !== expected.length ||
    names.some((name) => !expected.includes(name))
  )
    throw Error("Invalid metrics inventory.");
}

/** Fixed labels only. Prometheus stores floats; JSON retains exact counts. */
export function formatOperationsMetrics(report: OperationsReport): string {
  if (report.collection_status === "unavailable")
    return unavailable(report.reason);
  try {
    inventory(
      report.queues.map((q) => q.name),
      videoWorkerQueues,
    );
    inventory(
      report.outboxes.map((q) => q.name),
      outboxes,
    );
    inventory(
      report.deliveries.map((q) => q.kind),
      deliveries,
    );
    const families = new Map<string, string[]>();
    const emit = (
      name: string,
      help: string,
      value: number | string,
      labels?: Record<string, string>,
    ) => {
      if (
        (typeof value === "string" && !/^\d+$/.test(value)) ||
        (typeof value === "number" && (!Number.isFinite(value) || value < 0)) ||
        (typeof value !== "string" && typeof value !== "number")
      )
        throw Error("Invalid observation.");
      name = "orilla_operations_" + name;
      const family = families.get(name) ?? [
        `# HELP ${name} ${help}`,
        `# TYPE ${name} gauge`,
      ];
      const suffix = labels
        ? "{" +
          Object.entries(labels)
            .map(([k, v]) => `${k}="${v}"`)
            .join(",") +
          "}"
        : "";
      family.push(`${name}${suffix} ${value}`);
      families.set(name, family);
    };
    emit(
      "collection_success",
      "Whether the database snapshot is available.",
      1,
    );
    emit(
      "observed_timestamp_seconds",
      "Database snapshot time in Unix seconds.",
      Date.parse(report.observed_at) / 1000,
    );
    emit(
      "broker_schema",
      "Observed supported pg-boss schema version.",
      report.broker_schema,
    );
    emit(
      "max_wait_seconds",
      "Configured attention threshold, not a service SLA.",
      report.max_wait_seconds,
    );
    emit(
      "attention_signals",
      "Attention signals in this snapshot, not cumulative alerts.",
      report.signals.length,
    );
    for (const state of ["live", "quiet", "stopped"] as const)
      emit(
        "broker_instances",
        "Broker registrations, not worker health.",
        report.broker_instances[state],
        { state },
      );
    for (const q of report.queues) {
      if (typeof q.registered !== "boolean")
        throw Error("Invalid observation.");
      emit(
        "queue_registered",
        "Whether the expected queue is registered.",
        Number(q.registered),
        { queue: q.name },
      );
      for (const state of [
        "ready",
        "deferred",
        "blocked",
        "active",
        "failed",
        "completed",
        "cancelled",
      ] as const)
        emit(
          "queue_jobs",
          "Current retained jobs by state; not throughput or error rate.",
          q[state],
          { queue: q.name, state },
        );
      emit(
        "queue_expired_active_leases",
        "Active jobs past runtime or heartbeat deadline.",
        q.expired_active_leases,
        { queue: q.name },
      );
      if (q.oldest_ready_seconds !== null)
        emit(
          "queue_oldest_ready_seconds",
          "Oldest schedule-ready wait, excluding deferral.",
          q.oldest_ready_seconds,
          { queue: q.name },
        );
      if (q.oldest_active_seconds !== null)
        emit(
          "queue_oldest_active_seconds",
          "Age of the oldest active job.",
          q.oldest_active_seconds,
          { queue: q.name },
        );
    }
    for (const q of report.outboxes)
      emit(
        "outbox_pending",
        "Unsent media dispatch receipts, with no invented age.",
        q.pending,
        { outbox: q.name },
      );
    for (const q of report.deliveries) {
      for (const state of [
        "outstanding",
        "ready_by_schedule",
        "scheduled",
        "leased",
        "expired_leases",
        "exhausted",
        "terminal_failed",
      ] as const)
        emit(
          "deliveries",
          "Outstanding delivery observations; readiness is by schedule only.",
          q[state],
          { kind: q.kind, state },
        );
      if (q.oldest_ready_seconds !== null)
        emit(
          "delivery_oldest_ready_seconds",
          "Oldest delivery wait by schedule, not provider readiness.",
          q.oldest_ready_seconds,
          { kind: q.kind },
        );
    }
    return (
      [...families.values()].flat().join("\n") +
      "\n" +
      formatStorageMetrics(report.storage) +
      formatStorageRecoveryMetrics(report.storage_recovery)
    );
  } catch {
    return unavailable("OBSERVATION_FAILED");
  }
}

export function createOperationsMetricsServer({
  token,
  collect,
  collectReadiness,
  now,
}: {
  token: string;
  collect: () => Promise<OperationsReport>;
  collectReadiness?: () => Promise<string>;
  now?: () => number;
}) {
  return createPrivateMetricsServer({
    token,
    now,
    collect: async () => {
      const [operations, readiness] = await Promise.all([
        Promise.resolve()
          .then(collect)
          .then(formatOperationsMetrics)
          .catch(() => unavailable("OBSERVATION_FAILED")),
        collectReadiness
          ? Promise.resolve()
              .then(collectReadiness)
              .catch(() => "")
          : "",
      ]);
      return operations + readiness;
    },
    unavailableBody: unavailable("OBSERVATION_FAILED"),
  });
}
