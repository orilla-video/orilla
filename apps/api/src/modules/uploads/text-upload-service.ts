import { randomUUID, createHash } from "node:crypto";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import type { Upload } from "../../../../../packages/core/types.js";
import {
  normalizeTrackMetadata,
  trackEvent,
} from "../../../../../packages/core/assets/tracks.js";
import type { TextTrackRequest } from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";

export type TextUploadRequest = Omit<TextTrackRequest, "url" | "type"> & {
  filename: string;
  sizeBytes: number;
  contentType: string;
  fingerprint: string;
};
export async function reserveTextUpload(
  tenant: string,
  assetId: string,
  input: TextUploadRequest,
  idem: string,
): Promise<Upload> {
  const { filename, sizeBytes, contentType, fingerprint, ...settings } = input;
  let metadata;
  try {
    metadata = normalizeTrackMetadata({ ...settings, type: "text" as const });
  } catch {
    throw apiError(
      400,
      "invalid_parameters",
      "Check the track language, name, and type.",
    );
  }
  const identity = `text:${assetId}:${idem.toLowerCase()}`;
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        filename,
        sizeBytes,
        contentType,
        fingerprint,
        metadata.text_type,
        metadata.language_code,
        metadata.name,
        metadata.closed_captions ?? null,
        metadata.passthrough ?? null,
      ]),
    )
    .digest("hex");
  return transaction(async (db) => {
    const parent = (
      await db.query(
        "SELECT status FROM assets WHERE id=$1 AND tenant_id=$2 AND status NOT IN ('deleting','deleted') FOR UPDATE",
        [assetId, tenant],
      )
    ).rows[0];
    if (!parent) throw apiError(404, "not_found", "Video not found.");
    const previous = (
      await db.query(
        "SELECT * FROM uploads WHERE tenant_id=$1 AND idempotency_key=$2",
        [tenant, identity],
      )
    ).rows[0];
    if (previous) {
      if (previous.request_hash !== hash)
        throw apiError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "The request has changed. Add another track to choose a different file.",
        );
      return previous;
    }
    if (parent.status !== "ready")
      throw apiError(
        400,
        "invalid_parameters",
        "Wait until the video is ready.",
      );
    if (
      (
        await db.query(
          "SELECT 1 FROM text_tracks WHERE asset_id=$1 AND track_type='text' AND name=$2 AND status NOT IN ('deleting','deleted')",
          [assetId, metadata.name],
        )
      ).rowCount
    )
      throw apiError(
        400,
        "invalid_parameters",
        "A track with that name already exists. Use a different name.",
      );
    const trackId = randomUUID(),
      id = randomUUID(),
      prefix = `assets/${assetId}/tracks/${trackId}/uploads/${id}`,
      key = prefix + "/original";
    await db.query(
      "INSERT INTO text_tracks(id,asset_id,track_type,text_type,language_code,name,closed_captions,passthrough,source_key,is_internal_source) VALUES($1,$2,'text',$3,$4,$5,$6,$7,$8,false)",
      [
        trackId,
        assetId,
        metadata.text_type,
        metadata.language_code,
        metadata.name,
        metadata.closed_captions ?? null,
        metadata.passthrough ?? null,
        key,
      ],
    );
    await db.query(
      "INSERT INTO track_attempts(token,track_id,output_prefix) VALUES($1,$2,$3)",
      [id, trackId, prefix],
    );
    await db.query(
      "UPDATE assets SET input_info=COALESCE(input_info,'[{}]'::jsonb)||jsonb_build_array(jsonb_build_object('settings',$2::jsonb,'track_id',$3::text)) WHERE id=$1",
      [assetId, JSON.stringify(metadata), trackId],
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
          sizeBytes,
          trackId,
          filename,
          fingerprint,
        ],
      )
    ).rows[0];
  });
}
