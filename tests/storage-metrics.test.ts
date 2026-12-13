import { expect, it } from "vitest";
import type { StorageObservation } from "../packages/core/infrastructure/storage-operations.js";
import { formatStorageMetrics } from "../packages/core/infrastructure/storage-metrics.js";
const observed = (): Extract<
  StorageObservation,
  { collection_status: "complete" }
> => ({
  collection_status: "complete",
  scope: "scheduled_asset_inventory",
  tracked_assets: "1",
  measured_assets: "1",
  unknown_assets: "0",
  fresh_assets: "1",
  stale_assets: "0",
  error_assets: "0",
  inactive_records: "0",
  known_bytes: "0",
  fresh_bytes: "0",
  oldest_measurement_seconds: 0,
  statuses: {
    pending: "0",
    scanning: "0",
    complete: "1",
    partial: "0",
    error: "0",
  },
});
it("exports measured zero and actual zero age as gauges", () => {
  const text = formatStorageMetrics(observed());
  expect(text).toContain(
    'orilla_storage_inventory_bytes{coverage="known"} 0\n',
  );
  expect(text).toContain(
    "orilla_storage_inventory_oldest_measurement_seconds 0\n",
  );
  expect(text).toContain("# TYPE orilla_storage_inventory_bytes gauge");
});
it("omits unknown byte and age samples instead of inventing zero", () => {
  const row = observed();
  Object.assign(row, {
    measured_assets: "0",
    unknown_assets: "1",
    fresh_assets: "0",
    known_bytes: null,
    fresh_bytes: null,
    oldest_measurement_seconds: null,
  });
  row.statuses = {
    pending: "1",
    scanning: "0",
    complete: "0",
    partial: "0",
    error: "0",
  };
  const text = formatStorageMetrics(row);
  expect(text).not.toContain("orilla_storage_inventory_bytes{");
  expect(text).not.toContain(
    "orilla_storage_inventory_oldest_measurement_seconds ",
  );
  expect(text).toContain(
    'orilla_storage_inventory_assets{coverage="unknown"} 1\n',
  );
});
it("keeps known stale bytes distinct from fresh coverage", () => {
  const row = observed();
  Object.assign(row, {
    fresh_assets: "0",
    stale_assets: "1",
    error_assets: "1",
    known_bytes: "17",
    fresh_bytes: null,
  });
  row.statuses = {
    pending: "0",
    scanning: "0",
    complete: "0",
    partial: "0",
    error: "1",
  };
  const text = formatStorageMetrics(row);
  expect(text).toContain('coverage="known"} 17\n');
  expect(text).not.toContain(
    'orilla_storage_inventory_bytes{coverage="fresh"}',
  );
});
it("preserves decimal byte text before Prometheus numeric storage", () => {
  const row = observed();
  row.known_bytes = row.fresh_bytes = "9007199254740993";
  expect(formatStorageMetrics(row)).toContain(
    'coverage="known"} 9007199254740993\n',
  );
});
it.each(["known_bytes", "tracked_assets"] as const)(
  "rejects invalid %s without exposing partial metrics or reflected content",
  (field) => {
    const row = observed();
    row[field] = 'PRIVATE\nmetric{raw="value"} 1';
    const text = formatStorageMetrics(row);
    expect(text).not.toContain("PRIVATE");
    expect(text).not.toContain("inventory_bytes{");
    expect(text).toContain("orilla_storage_inventory_collection_success 0\n");
  },
);
it("reports unavailable separately from a successful queue observation", () => {
  const text = formatStorageMetrics({
    collection_status: "unavailable",
    reason: "ACCESS_DENIED",
  });
  expect(text).toContain("orilla_storage_inventory_collection_success 0\n");
  expect(text).toContain('reason="ACCESS_DENIED"');
  expect(text).not.toContain("inventory_assets{");
});
it("rejects incomplete coverage instead of producing a misleading total", () => {
  const row = observed();
  row.measured_assets = "2";
  expect(formatStorageMetrics(row)).toContain(
    "orilla_storage_inventory_collection_success 0\n",
  );
});
