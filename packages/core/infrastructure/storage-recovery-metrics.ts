import type { StorageRecoveryObservation } from "./storage-recovery-operations.js";
const reasons = new Set([
  "ACCESS_DENIED",
  "OBSERVATION_BUSY",
  "OBSERVATION_TIMEOUT",
  "APPLICATION_SCHEMA_UNAVAILABLE",
  "OBSERVATION_FAILED",
]);
function unavailable(reason: string) {
  return (
    "# HELP orilla_storage_recovery_collection_success Whether durable storage receipt metadata is available.\n# TYPE orilla_storage_recovery_collection_success gauge\norilla_storage_recovery_collection_success 0\n" +
    '# HELP orilla_storage_recovery_collection_error Current fixed observation failure reason.\n# TYPE orilla_storage_recovery_collection_error gauge\norilla_storage_recovery_collection_error{reason="' +
    (reasons.has(reason) ? reason : "OBSERVATION_FAILED") +
    '"} 1\n'
  );
}
/** Counts are receipts, not unique objects, storage bytes or evidence of safe retirement. */
export function formatStorageRecoveryMetrics(
  value?: StorageRecoveryObservation,
): string {
  if (!value) return unavailable("OBSERVATION_FAILED");
  if (value.collection_status === "unavailable")
    return unavailable(value.reason);
  try {
    if (value.scope !== "durable_storage_receipts")
      throw Error("Invalid scope");
    const count = (value: string) => {
      if (typeof value !== "string" || !/^\d+$/.test(value))
        throw Error("Invalid count");
      return BigInt(value);
    };
    const states = ["unknown", "finished", "cleaned"] as const;
    for (const state of states) count(value.write_receipts[state]);
    const ids = count(value.multipart_ids),
      due = count(value.multipart_due_ids);
    if (due > ids) throw Error("Invalid schedule coverage");
    for (const [age, amount] of [
      [value.oldest_unknown_write_seconds, count(value.write_receipts.unknown)],
      [value.oldest_multipart_due_seconds, due],
    ] as const)
      if (
        (age === null) !== (amount === 0n) ||
        (age !== null &&
          (typeof age !== "number" || !Number.isFinite(age) || age < 0))
      )
        throw Error("Invalid age coverage");
    const lines: string[] = [];
    const family = (name: string, help: string) => {
      lines.push(
        `# HELP orilla_storage_recovery_${name} ${help}`,
        `# TYPE orilla_storage_recovery_${name} gauge`,
      );
    };
    const emit = (name: string, number: string | number, labels = "") =>
      lines.push(`orilla_storage_recovery_${name}${labels} ${number}`);
    family(
      "collection_success",
      "Whether durable storage receipt metadata is available.",
    );
    emit("collection_success", 1);
    family(
      "write_receipts",
      "Write receipts by confirmation state; finished includes retained live media, unknown is not proof of a failed writer.",
    );
    for (const state of states)
      emit("write_receipts", value.write_receipts[state], `{state="${state}"}`);
    family(
      "multipart_ids",
      "Durable known multipart IDs requiring periodic checks, not physical parts or bytes.",
    );
    emit("multipart_ids", value.multipart_ids);
    family("multipart_due_ids", "Known multipart ID checks ready by schedule.");
    emit("multipart_due_ids", value.multipart_due_ids);
    if (value.oldest_unknown_write_seconds !== null) {
      family(
        "oldest_unknown_write_seconds",
        "Age of oldest unconfirmed write receipt; age cannot authorize retirement.",
      );
      emit("oldest_unknown_write_seconds", value.oldest_unknown_write_seconds);
    }
    if (value.oldest_multipart_due_seconds !== null) {
      family(
        "oldest_multipart_due_seconds",
        "Oldest schedule-ready multipart check wait, bounded by first observation.",
      );
      emit("oldest_multipart_due_seconds", value.oldest_multipart_due_seconds);
    }
    return lines.join("\n") + "\n";
  } catch {
    return unavailable("OBSERVATION_FAILED");
  }
}
