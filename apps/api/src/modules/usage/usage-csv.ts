import type {
  UsageAsset,
  UsageResponse,
} from "../../../../../packages/sdk/src/usage.js";
import { apiError } from "../../shared/auth.js";
export const USAGE_CSV_MAX_ASSETS = 10000;
const maxBytes = 20 * 1024 * 1024;
const columns = [
  "record_type",
  "schema_version",
  "generated_at",
  "environment_id",
  "timeframe_start",
  "timeframe_end",
  "asset_id",
  "title",
  "asset_status",
  "storage_observed_bytes",
  "storage_measured_assets",
  "storage_unknown_assets",
  "storage_stale_assets",
  "storage_error_assets",
  "storage_status",
  "storage_started_at",
  "storage_finished_at",
  "storage_stale",
  "storage_error",
  "delivery_confirmed_bytes",
  "delivery_completed_requests",
  "delivery_incomplete_requests",
  "delivery_pending_requests",
  "delivery_known_duration_ms",
  "delivery_unknown_duration_requests",
  "measurement_policy",
  "storage_policy",
  "private_mux_billing_parity",
];
const cell = (raw: unknown) => {
  let value = raw === null || raw === undefined ? "" : String(raw);
  if (
    /^[\s\u0000-\u001f]*[=+\-@＝＋－＠]/u.test(value) ||
    /^[\t\r\n]/.test(value)
  )
    value = "'" + value;
  return '"' + value.replaceAll('"', '""') + '"';
};
export function encodeUsageCSV(
  report: UsageResponse,
  environmentId: string,
  generatedAt: Date,
  schema: "v1" | "v2" | "v3" = "v1",
): Buffer {
  if (
    report.total_row_count > USAGE_CSV_MAX_ASSETS ||
    report.data.assets.length !== report.total_row_count
  )
    throw apiError(
      413,
      "usage_export_limit",
      "Reduce the usage period or select one asset for a complete export.",
    );
  if (
    schema !== "v1" &&
    (!report.data.ingest || report.data.assets.some((a) => !a.ingest))
  )
    throw apiError(
      503,
      "usage_ingest_unavailable",
      "Primary input data unavailable.",
    );
  if (
    schema === "v3" &&
    (!report.data.auxiliary_ingest ||
      report.data.assets.some((a) => !a.auxiliary_ingest))
  )
    throw apiError(
      503,
      "usage_auxiliary_unavailable",
      "Auxiliary input data unavailable.",
    );
  const selectedColumns =
    schema === "v1"
      ? columns
      : [
          ...columns,
          "ingest_accepted_bytes",
          "ingest_accepted_sources",
          "ingest_known_duration_ms",
          "ingest_known_duration_sources",
          "ingest_unknown_duration_sources",
          "ingest_assets_without_history",
          ...(schema === "v3"
            ? [
                "auxiliary_ingest_accepted_bytes",
                "auxiliary_ingest_accepted_sources",
                "auxiliary_ingest_audio_sources",
                "auxiliary_ingest_text_sources",
                "auxiliary_ingest_known_audio_duration_ms",
                "auxiliary_ingest_known_audio_duration_sources",
                "auxiliary_ingest_unknown_audio_duration_sources",
                "auxiliary_ingest_tracks_without_history",
              ]
            : []),
        ];
  const parts: Buffer[] = [Buffer.from("\uFEFF")];
  let bytes = 3;
  const append = (values: unknown[]) => {
    const row = Buffer.from(values.map(cell).join(",") + "\r\n");
    bytes += row.byteLength;
    if (bytes > maxBytes)
      throw apiError(
        413,
        "usage_export_limit",
        "CSV exceeds20MiB; select one asset or a shorter period.",
      );
    parts.push(row);
  };
  append(selectedColumns);
  const shared = {
    schema_version: "orilla.usage.csv." + schema,
    generated_at: generatedAt.toISOString(),
    environment_id: environmentId,
    timeframe_start: new Date(report.timeframe[0] * 1000).toISOString(),
    timeframe_end: new Date(report.timeframe[1] * 1000).toISOString(),
    measurement_policy: report.policy.measurement,
    storage_policy: report.policy.storage,
    private_mux_billing_parity: false,
  };
  const row = (
    type: string,
    storage: Record<string, unknown>,
    delivery: UsageResponse["data"]["delivery"],
    asset?: UsageAsset,
  ) => {
    const values: Record<string, unknown> = {
      ...shared,
      record_type: type,
      asset_id: asset?.asset_id,
      title: asset?.title,
      asset_status: asset?.status,
    };
    for (const [k, v] of Object.entries(storage)) values["storage_" + k] = v;
    for (const [k, v] of Object.entries(delivery)) values["delivery_" + k] = v;
    if (schema !== "v1")
      for (const [k, v] of Object.entries(
        asset ? asset.ingest! : report.data.ingest!,
      ))
        values["ingest_" + k] = v;
    if (schema === "v3")
      for (const [k, v] of Object.entries(
        asset ? asset.auxiliary_ingest! : report.data.auxiliary_ingest!,
      ))
        values["auxiliary_ingest_" + k] = v;
    append(selectedColumns.map((key) => values[key]));
  };
  row("summary", report.data.storage, report.data.delivery);
  for (const asset of report.data.assets)
    row(
      "asset",
      asset.storage as unknown as Record<string, unknown>,
      asset.delivery,
      asset,
    );
  return Buffer.concat(parts, bytes);
}
