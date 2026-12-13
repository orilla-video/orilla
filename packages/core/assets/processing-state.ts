import type { AssetProcessing } from "../../contracts/library.js";
import type { Asset } from "../types.js";

/** Shared by the encoding lease claim, cleanup wait and read-only status. */
export const encodingLeaseMinutes = 5;

/** A lease observation, not a codec stage, percentage, queue position or ETA. */
export function describeAssetProcessing(
  asset: Pick<Asset, "status" | "processing_token" | "processing_started_at">,
  now = Date.now(),
): AssetProcessing | null {
  if (asset.status !== "processing") return null;
  const timestamp = asset.processing_started_at
    ? new Date(asset.processing_started_at).getTime()
    : NaN;
  const valid = Number.isFinite(timestamp);
  return {
    phase: !asset.processing_token
      ? "queued"
      : valid &&
          timestamp >= now - encodingLeaseMinutes * 60_000 &&
          timestamp <= now + 5000
        ? "running"
        : "recovering",
    checked_at: new Date(now).toISOString(),
    last_update_at: valid ? new Date(timestamp).toISOString() : null,
  };
}
