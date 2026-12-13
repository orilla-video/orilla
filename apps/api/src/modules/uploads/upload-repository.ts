import { randomUUID } from "node:crypto";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { recordInitialInputs } from "../../../../../packages/core/assets/inputs.js";
import type {
  AssetSettings,
  OverlayInput,
} from "../../../../../packages/contracts/mux.js";
import type { Upload } from "../../../../../packages/core/types.js";
import { apiError } from "../../shared/auth.js";

export interface CreateUploadRequest {
  max_resolution_tier?: AssetSettings["max_resolution_tier"];
  test?: boolean;
  normalize_audio?: boolean;
  overlays?: OverlayInput[];
  filename: string;
  sizeBytes: number;
  contentType: string;
  title: string;
}

export async function getUpload(
  tenantId: string,
  id: string,
  trackOnly = false,
) {
  const result = await pool.query<
    Upload & {
      input_info: import("../../../../../packages/core/assets/inputs.js").StoredInputInfo[];
      track_type: "audio" | "text" | null;
      test: boolean;
      test_expires_at: Date | null;
      normalize_audio: boolean;
      max_resolution_tier: AssetSettings["max_resolution_tier"];
    }
  >(
    `SELECT u.*,t.track_type,a.input_info,COALESCE(a.compat_settings->'test','false'::jsonb) AS test,a.test_expires_at,COALESCE(a.compat_settings->'normalize_audio','false'::jsonb) AS normalize_audio,
      COALESCE(a.compat_settings->>'max_resolution_tier','1080p') AS max_resolution_tier
      FROM uploads u JOIN assets a ON a.id=u.asset_id AND a.tenant_id=u.tenant_id
      LEFT JOIN text_tracks t ON t.id=u.track_id AND t.asset_id=u.asset_id
      WHERE u.id=$1 AND u.tenant_id=$2 AND (NOT $3::boolean OR u.track_id IS NOT NULL)`,
    [id, tenantId, trackOnly],
  );
  if (!result.rowCount) throw apiError(404, "NOT_FOUND", "Upload not found.");
  return result.rows[0];
}

export async function reserveUploadRecord(
  tenantId: string,
  request: CreateUploadRequest,
  idempotencyKey: string,
  requestHash: string,
  overlays: OverlayInput[],
) {
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      tenantId + ":" + idempotencyKey,
    ]);
    const existing = await db.query(
      "SELECT * FROM uploads WHERE tenant_id=$1 AND idempotency_key=$2",
      [tenantId, idempotencyKey],
    );
    if (existing.rowCount) {
      if (existing.rows[0].request_hash !== requestHash)
        throw apiError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "This key already belongs to another file.",
        );
      return existing.rows[0] as Upload;
    }
    const assetId = randomUUID(),
      id = randomUUID(),
      key = `assets/${assetId}/source`;
    await db.query(
      "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,compat_settings) VALUES($1,$2,$3,$4,$5,'uploading',$6,$7,$8)",
      [
        assetId,
        tenantId,
        randomUUID(),
        request.title,
        request.filename,
        key,
        request.sizeBytes,
        JSON.stringify({
          max_resolution_tier: request.max_resolution_tier ?? "1080p",
          test: request.test ?? false,
          normalize_audio: request.normalize_audio ?? false,
        }),
      ],
    );
    await recordInitialInputs(db, assetId, {}, [], [], overlays);
    const row = await db.query<Upload>(
      "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
      [
        id,
        tenantId,
        assetId,
        idempotencyKey,
        requestHash,
        key,
        request.sizeBytes,
      ],
    );
    return row.rows[0];
  });
}

export async function cancelUploadRecord(upload: Upload) {
  return transaction(async (db) => {
    const a = await db.query(
      "UPDATE assets SET status='deleting',generation=generation+1 WHERE id=$1 AND status NOT IN ('deleting','deleted') RETURNING generation",
      [upload.asset_id],
    );
    await db.query("UPDATE uploads SET status='cancelled' WHERE id=$1", [
      upload.id,
    ]);
    if (a.rowCount)
      await db.query(
        "INSERT INTO job_outbox(kind,asset_id,generation) VALUES('cleanup',$1,$2) ON CONFLICT DO NOTHING",
        [upload.asset_id, a.rows[0].generation],
      );
  });
}
