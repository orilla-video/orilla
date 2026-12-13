import { config } from "../../../../../packages/core/infrastructure/config.js";
import type { Upload } from "../../../../../packages/core/types.js";

export const describeUpload = (u: Upload) => ({
  ...(u.track_id
    ? { trackId: u.track_id, filename: u.filename, fingerprint: u.fingerprint }
    : {}),
  assetId: u.asset_id,
  uploadId: u.id,
  key: u.object_key,
  s3UploadId: u.s3_id,
  sizeBytes: Number(u.size_bytes),
  partSize: config.partSize,
  expiresAt: u.expires_at,
  status: u.status,
});
