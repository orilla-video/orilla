import { requestLegacyMP4 } from "../../../../../packages/core/assets/legacy-mp4.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { s3 } from "../../../../../packages/core/infrastructure/storage.js";
import type { Asset } from "../../../../../packages/core/types.js";
import type { AssetSettings } from "../../../../../packages/contracts/mux.js";
import {
  initialTextTracks,
  normalizePrimaryAudio,
  insertTextTracks,
  publicAssetSettings,
  trackEvent,
} from "../../../../../packages/core/assets/tracks.js";
import {
  insertRenditions,
  validateStaticRequests,
} from "../../../../../packages/core/assets/renditions.js";
import { requestMaster } from "../../../../../packages/core/assets/master.js";
import {
  clipCaptions,
  validateClipRange,
} from "../../../../../packages/media/processing/clips.js";
import { apiError } from "../../shared/auth.js";
import { recordInitialInputs } from "../../../../../packages/core/assets/inputs.js";
export type ClipRange = {
  start_time?: number;
  end_time?: number;
  type?: "video" | "audio";
  language_code?: string;
  name?: string;
};
export async function createClippedAsset(
  tenant: string,
  address: string,
  range: ClipRange,
  settings: AssetSettings,
  idempotencyKey?: string,
) {
  const match =
    /^mux:\/\/assets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      address,
    );
  if (!match)
    throw apiError(400, "invalid_parameters", "Invalid asset clip URL.");
  const error = validateStaticRequests(
    settings.static_renditions ?? [],
    settings.mp4_support,
  );
  if (error) throw apiError(400, "invalid_parameters", error);
  let extra;
  try {
    extra = initialTextTracks(settings.inputs);
  } catch {
    throw apiError(400, "invalid_parameters", "Invalid initial text tracks.");
  }
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify([address, range.start_time, range.end_time, settings]),
    )
    .digest("hex");
  return transaction(async (db) => {
    if (idempotencyKey) {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `clip:${tenant}:${idempotencyKey}`,
      ]);
      const previous = (
        await db.query(
          "SELECT request_hash,asset_id FROM asset_clip_requests WHERE tenant_id=$1 AND idempotency_key=$2",
          [tenant, idempotencyKey],
        )
      ).rows[0];
      if (previous) {
        if (previous.request_hash !== requestHash)
          throw apiError(
            409,
            "idempotency_conflict",
            "The request has changed. Start a new clip.",
          );
        const existing = (
          await db.query<Asset>("SELECT * FROM assets WHERE id=$1", [
            previous.asset_id,
          ])
        ).rows[0];
        if (["deleting", "deleted"].includes(existing.status))
          throw apiError(
            410,
            "asset_deleted",
            "This clip has already been deleted. Start a new clip.",
          );
        return existing;
      }
    }
    // Lock prevents source deletion or track edits until the private text snapshot is durable.
    const parent = (
      await db.query<Asset>(
        "SELECT * FROM assets WHERE id=$1 AND tenant_id=$2 AND status NOT IN ('deleting','deleted') FOR UPDATE",
        [match[1], tenant],
      )
    ).rows[0];
    if (!parent) throw apiError(404, "not_found", "Source asset not found.");
    if (parent.status !== "ready")
      throw apiError(
        409,
        "asset_not_ready",
        "Wait for the source asset to be ready.",
      );
    const start = range.start_time ?? 0,
      end = range.end_time ?? Number(parent.duration);
    try {
      validateClipRange(start, end, Number(parent.duration));
    } catch {
      throw apiError(
        400,
        "invalid_parameters",
        "Clip must span at least 0.5 seconds within the source duration.",
      );
    }
    const tracks = (
      await db.query(
        "SELECT * FROM text_tracks WHERE asset_id=$1 AND status NOT IN ('deleting','deleted') ORDER BY created_at,id",
        [parent.id],
      )
    ).rows;
    if (tracks.some((t) => t.status !== "ready"))
      throw apiError(
        409,
        "tracks_not_ready",
        "Wait for source tracks to be ready or remove failed tracks.",
      );
    const primaryAudio = (parent.media_tracks ?? []).find(
      (t) => t.type === "audio" && t.primary === true,
    );
    const primaryMetadata = normalizePrimaryAudio({
      language_code: range.language_code ?? primaryAudio?.language_code,
      name:
        range.name ??
        (range.language_code === undefined ? primaryAudio?.name : undefined),
    });
    if (
      tracks.some(
        (t) =>
          t.track_type === "audio" &&
          t.name === (primaryMetadata.name ?? "Default"),
      )
    )
      throw apiError(
        400,
        "invalid_parameters",
        "Audio track names must be unique.",
      );
    const names = [
      ...tracks.filter((t) => t.track_type === "text").map((t) => t.name),
      ...extra.map((t) => t.name),
    ];
    if (new Set(names).size !== names.length)
      throw apiError(
        400,
        "invalid_parameters",
        "Text track names must be unique.",
      );
    const snapshots = [];
    for (const track of tracks.filter((t) => t.track_type === "text")) {
      const response = await s3.send(
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: `${track.output_prefix}/track.vtt`,
        }),
        { abortSignal: AbortSignal.timeout(10_000) },
      );
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
          size += chunk.length;
          if (size > 5 * 1024 * 1024)
            throw new Error("Caption snapshot exceeds limit");
          chunks.push(chunk);
        }
      } finally {
        (response.Body as { destroy?: () => void })?.destroy?.();
      }
      snapshots.push({
        ...track,
        text: clipCaptions(Buffer.concat(chunks), start, end).text,
      });
    }
    const id = randomUUID();
    const asset = (
      await db.query<Asset>(
        `INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,mux_managed,compat_settings,source_asset_id,clip_spec)
   VALUES($1,$2,$3,$4,'clip.mp4','processing',$5,0,true,$6,$7,$8) RETURNING *`,
        [
          id,
          tenant,
          randomUUID(),
          settings.meta?.title || "Clip",
          `assets/${id}/source`,
          JSON.stringify({
            ...publicAssetSettings(settings),
            test:
              parent.compat_settings.test === true || settings.test === true,
          }),
          parent.id,
          JSON.stringify({
            source_key: parent.source_key,
            start_time: start,
            end_time: end,
          }),
        ],
      )
    ).rows[0];
    if (parent.test_expires_at) {
      await db.query(
        "UPDATE assets SET test_expires_at=LEAST(test_expires_at,$2) WHERE id=$1",
        [id, parent.test_expires_at],
      );
      asset.test_expires_at = parent.test_expires_at;
    }
    const policies = settings.playback_policies ?? [];
    for (const policy of typeof policies === "string" ? [policies] : policies)
      await db.query(
        "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,$3)",
        [randomBytes(24).toString("base64url"), id, policy],
      );
    const inheritedInputs: Record<string, unknown>[] = [],
      inheritedIds: string[] = [];
    for (const track of tracks.filter((t) => t.track_type === "audio")) {
      if (!track.source_key)
        throw apiError(
          409,
          "tracks_not_ready",
          "Audio source is not retained.",
        );
      const trackId = randomUUID();
      await db.query(
        "INSERT INTO text_tracks(id,asset_id,track_type,language_code,name,passthrough,source_key,source_track_id,clip_start_time,is_internal_source) VALUES($1,$2,'audio',$3,$4,$5,$6,$7,$8,true)",
        [
          trackId,
          id,
          track.language_code,
          track.name,
          track.passthrough,
          track.source_key,
          track.id,
          Number(track.clip_start_time) + start,
        ],
      );
      await db.query(
        "INSERT INTO track_outbox(track_id,kind,generation) VALUES($1,'track-ingest',1)",
        [trackId],
      );
      await trackEvent(db, trackId, "video.asset.track.created");
      inheritedInputs.push({
        type: "audio",
        language_code: track.language_code,
        name: track.name,
        ...(track.passthrough === null
          ? {}
          : { passthrough: track.passthrough }),
      });
      inheritedIds.push(trackId);
    }
    for (const track of snapshots) {
      const trackId = randomUUID();
      await db.query(
        `INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,closed_captions,source_text,is_internal_source) VALUES($1,$2,$3,$4,$5,$6,$7,true)`,
        [
          trackId,
          id,
          track.text_type,
          track.language_code,
          track.name,
          track.closed_captions,
          track.text,
        ],
      );
      await db.query(
        "INSERT INTO track_outbox(track_id,kind,generation) VALUES($1,'track-ingest',1)",
        [trackId],
      );
      await trackEvent(db, trackId, "video.asset.track.created");
      inheritedInputs.push({
        type: "text",
        text_type: track.text_type,
        language_code: track.language_code,
        name: track.name,
        ...(track.closed_captions !== null
          ? { closed_captions: track.closed_captions }
          : {}),
      });
      inheritedIds.push(trackId);
    }
    const extraIds = await insertTextTracks(db, id, extra);
    await recordInitialInputs(
      db,
      id,
      {
        url: address,
        start_time: start,
        end_time: end,
        ...(range.type ? { type: range.type } : {}),
        ...primaryMetadata,
      },
      [...inheritedInputs, ...extra],
      [...inheritedIds, ...extraIds],
      [...inheritedInputs, ...(settings.inputs ?? [])],
    );
    await insertRenditions(db, id, settings.static_renditions ?? []);
    if (settings.mp4_support !== undefined)
      await requestLegacyMP4(db, id, settings.mp4_support);
    if (settings.master_access === "temporary")
      await requestMaster(db, id, "temporary");
    await db.query(
      "SELECT queue_compatible_event($1,'video.asset.created','asset',$2::text,compatible_asset_data($2::text::uuid))",
      [tenant, id],
    );
    await db.query(
      "INSERT INTO job_outbox(kind,asset_id,generation) VALUES('encode',$1,1)",
      [id],
    );
    if (idempotencyKey)
      await db.query(
        "INSERT INTO asset_clip_requests(tenant_id,idempotency_key,request_hash,asset_id) VALUES($1,$2,$3,$4)",
        [tenant, idempotencyKey, requestHash, id],
      );
    return asset;
  });
}
