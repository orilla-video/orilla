import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { collectionDomain } from "./keys.js";

/** Optional public instrumentation settings; administrative credentials never enter descriptors. */
export async function playbackAnalytics(
  tenant: string,
  videoId: string,
  title: string,
) {
  const key = (
    await pool.query(
      "SELECT collection_key FROM data_collection_keys WHERE tenant_id=$1 AND revoked_at IS NULL ORDER BY created_at,id LIMIT 1",
      [tenant],
    )
  ).rows[0];
  if (!key) return {};
  let domain: string;
  try {
    domain = collectionDomain();
  } catch {
    return {};
  } // Media stays available if collector configuration is invalid.
  return {
    analytics: {
      collectionKey: key.collection_key as string,
      collectionDomain: domain,
      videoId,
      assetId: videoId,
      videoTitle: title.slice(0, 512),
    },
  };
}
