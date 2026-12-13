import type { StorageObservation } from "./storage-operations.js";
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
  return (
    '# HELP orilla_storage_inventory_collection_success Whether the scheduled inventory observation is available.\n# TYPE orilla_storage_inventory_collection_success gauge\norilla_storage_inventory_collection_success 0\n# HELP orilla_storage_inventory_collection_error Current fixed observation failure reason.\n# TYPE orilla_storage_inventory_collection_error gauge\norilla_storage_inventory_collection_error{reason="' +
    (reasons.has(reason) ? reason : "OBSERVATION_FAILED") +
    '"} 1\n'
  );
}
export function formatStorageMetrics(value?: StorageObservation): string {
  if (!value) return unavailable("OBSERVATION_FAILED");
  if (value.collection_status === "unavailable")
    return unavailable(value.reason);
  try {
    if (value.scope !== "scheduled_asset_inventory")
      throw Error("Invalid scope");
    const count = (value: string) => {
      if (!/^\d+$/.test(value)) throw Error("Invalid count");
      return BigInt(value);
    };
    const measured = count(value.measured_assets),
      fresh = count(value.fresh_assets),
      unknown = count(value.unknown_assets),
      stale = count(value.stale_assets),
      tracked = count(value.tracked_assets);
    if (measured + unknown !== tracked || fresh + stale !== measured)
      throw Error("Incomplete coverage");
    const statuses = [
      "pending",
      "scanning",
      "complete",
      "partial",
      "error",
    ] as const;
    if (
      statuses.reduce((n, state) => n + count(value.statuses[state]), 0n) !==
        tracked ||
      count(value.error_assets) !==
        count(value.statuses.partial) + count(value.statuses.error)
    )
      throw Error("Incomplete status coverage");
    count(value.inactive_records);
    if (
      (value.known_bytes === null) !== (measured === 0n) ||
      (value.fresh_bytes === null) !== (fresh === 0n)
    )
      throw Error("Unknown byte coverage");
    for (const bytes of [value.known_bytes, value.fresh_bytes])
      if (bytes !== null) count(bytes);
    if (
      value.oldest_measurement_seconds !== null &&
      (!Number.isFinite(value.oldest_measurement_seconds) ||
        value.oldest_measurement_seconds < 0)
    )
      throw Error("Invalid age");
    const lines: string[] = [];
    const family = (name: string, help: string) => {
      lines.push(
        `# HELP orilla_storage_inventory_${name} ${help}`,
        `# TYPE orilla_storage_inventory_${name} gauge`,
      );
    };
    const emit = (name: string, number: string | number, labels = "") =>
      lines.push(`orilla_storage_inventory_${name}${labels} ${number}`);
    family(
      "collection_success",
      "Whether the scheduled inventory observation is available.",
    );
    emit("collection_success", 1);
    family(
      "freshness_seconds",
      "Existing Usage freshness window, not a service SLA.",
    );
    emit("freshness_seconds", 1200);
    family(
      "assets",
      "Scheduled asset inventory coverage; fresh, stale and unknown partition tracked records.",
    );
    for (const [coverage, number] of [
      ["fresh", value.fresh_assets],
      ["stale", value.stale_assets],
      ["unknown", value.unknown_assets],
    ])
      emit("assets", number, `{coverage="${coverage}"}`);
    family(
      "inactive_records",
      "Records with scanning disabled, excluded from scheduled inventory sums.",
    );
    emit("inactive_records", value.inactive_records);
    family(
      "scan_assets",
      "Scheduled records by latest scan status, not a live storage health probe.",
    );
    for (const state of statuses)
      emit("scan_assets", value.statuses[state], `{state="${state}"}`);
    if (value.known_bytes !== null || value.fresh_bytes !== null) {
      family(
        "bytes",
        "Sum of last complete readings; fresh is a subset of known, not an atomic physical inventory or quota.",
      );
      if (value.known_bytes !== null)
        emit("bytes", value.known_bytes, '{coverage="known"}');
      if (value.fresh_bytes !== null)
        emit("bytes", value.fresh_bytes, '{coverage="fresh"}');
    }
    if (value.oldest_measurement_seconds !== null) {
      family(
        "oldest_measurement_seconds",
        "Age of oldest scheduled last-complete measurement with known bytes.",
      );
      emit("oldest_measurement_seconds", value.oldest_measurement_seconds);
    }
    return lines.join("\n") + "\n";
  } catch {
    return unavailable("OBSERVATION_FAILED");
  }
}
