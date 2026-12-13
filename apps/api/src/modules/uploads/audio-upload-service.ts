import { randomUUID, createHash } from "node:crypto";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import type { Upload } from "../../../../../packages/core/types.js";
import {
  normalizePrimaryAudio,
  trackEvent,
} from "../../../../../packages/core/assets/tracks.js";
import { assertAudioTrackSlot } from "../tracks/track-service.js";
import { apiError } from "../../shared/auth.js";
export type AudioUploadRequest = {
  filename: string;
  sizeBytes: number;
  contentType: string;
  fingerprint: string;
  language_code: string;
  name?: string;
};
export async function reserveAudioUpload(
  tenant: string,
  assetId: string,
  input: AudioUploadRequest,
  idem: string,
): Promise<Upload> {
  let metadata;
  try {
    metadata = normalizePrimaryAudio(input);
  } catch {
    throw apiError(
      400,
      "invalid_parameters",
      "Check the audio language and name.",
    );
  }
  const identity = `audio:${assetId}:${idem.toLowerCase()}`,
    hash = createHash("sha256")
      .update(JSON.stringify({ ...input, ...metadata }))
      .digest("hex");
  return transaction(async (db) => {
    const parent = (
      await db.query(
        "SELECT media_tracks,status FROM assets WHERE id=$1 AND tenant_id=$2 AND status NOT IN ('deleting','deleted') FOR UPDATE",
        [assetId, tenant],
      )
    ).rows[0];
    if (!parent) throw apiError(404, "not_found", "Video not found.");
    const prior = (
      await db.query(
        "SELECT * FROM uploads WHERE tenant_id=$1 AND idempotency_key=$2",
        [tenant, identity],
      )
    ).rows[0];
    if (prior) {
      if (prior.request_hash !== hash)
        throw apiError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "The request has changed. Add another audio track to select a different file.",
        );
      return prior;
    }
    if (parent.status !== "ready")
      throw apiError(
        400,
        "invalid_parameters",
        "Wait until the video is ready.",
      );
    await assertAudioTrackSlot(
      db,
      assetId,
      parent.media_tracks,
      metadata.name!,
    );
    const trackId = randomUUID(),
      id = randomUUID(),
      prefix = `assets/${assetId}/tracks/${trackId}/uploads/${id}`,
      key = prefix + "/original";
    await db.query(
      "INSERT INTO text_tracks(id,asset_id,track_type,language_code,name,source_key,is_internal_source) VALUES($1,$2,'audio',$3,$4,$5,false)",
      [trackId, assetId, metadata.language_code, metadata.name, key],
    );
    await db.query(
      "INSERT INTO track_attempts(token,track_id,output_prefix) VALUES($1,$2,$3)",
      [id, trackId, prefix],
    );
    await db.query(
      "UPDATE assets SET input_info=COALESCE(input_info,'[{}]'::jsonb)||jsonb_build_array(jsonb_build_object('settings',$2::jsonb,'track_id',$3::text)) WHERE id=$1",
      [assetId, JSON.stringify({ type: "audio", ...metadata }), trackId],
    );
    await trackEvent(db, trackId, "video.asset.track.created");
    return (
      await db.query<Upload>(
        "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes,track_id,track_generation,filename,fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$10) RETURNING *",
        [
          id,
          tenant,
          assetId,
          identity,
          hash,
          key,
          input.sizeBytes,
          trackId,
          input.filename,
          input.fingerprint,
        ],
      )
    ).rows[0];
  });
}
