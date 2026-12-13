import { withPendingTrackUploads } from "./track-upload-service.js";
import type { PoolClient } from "pg";
import { createHash } from "node:crypto";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import {
  insertTextTracks,
  normalizeTrack,
  trackEvent,
} from "../../../../../packages/core/assets/tracks.js";
import type {
  TextTrackRequest,
  TrackRequest,
} from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";
import { patchPrimaryAudio, primaryAudio } from "../assets/primary-audio.js";
export type TrackPatch = Partial<
  Pick<
    TextTrackRequest,
    "language_code" | "name" | "closed_captions" | "passthrough"
  >
>;
const parentSql = (compatibleOnly: boolean) =>
  `SELECT id,status,media_tracks FROM assets WHERE id=$1 AND tenant_id=$2 ${compatibleOnly ? "AND mux_managed" : ""} AND status NOT IN ('deleted','deleting') FOR UPDATE`;
export async function listTextTracks(tenant: string, assetId: string) {
  const parent = await pool.query(
    "SELECT id FROM assets WHERE id=$1 AND tenant_id=$2 AND status NOT IN ('deleted','deleting')",
    [assetId, tenant],
  );
  if (!parent.rowCount) throw apiError(404, "not_found", "Video not found.");
  const tracks = (
    await pool.query(
      "SELECT compatible_track_data(id)||jsonb_build_object('error_code',error_code) AS data FROM text_tracks WHERE asset_id=$1 AND track_type='text' AND status NOT IN ('deleted','deleting') ORDER BY created_at,id",
      [assetId],
    )
  ).rows.map((r) => r.data);
  return withPendingTrackUploads(assetId, tracks);
}
/** Caller holds the parent asset lock for both URL and file reservations. */
export async function assertAudioTrackSlot(
  db: PoolClient,
  assetId: string,
  mediaTracks: Array<Record<string, unknown>>,
  name: string,
) {
  const primary = mediaTracks.find(
    (t) => t.type === "audio" && t.primary === true,
  );
  if (!primary)
    throw apiError(
      400,
      "invalid_parameters",
      "The video needs a primary audio track.",
    );
  const tracks = await db.query(
    "SELECT name FROM text_tracks WHERE asset_id=$1 AND track_type='audio' AND status NOT IN ('deleting','deleted')",
    [assetId],
  );
  if ((tracks.rowCount ?? 0) >= 10)
    throw apiError(
      400,
      "invalid_parameters",
      "You can add up to ten additional audio tracks.",
    );
  if (
    (primary.name ?? "Default") === name ||
    tracks.rows.some((t) => t.name === name)
  )
    throw apiError(
      400,
      "invalid_parameters",
      "An audio track with that name already exists. Use a different name.",
    );
}
export async function createTextTrack(
  tenant: string,
  assetId: string,
  body: TrackRequest,
  options: { compatibleOnly?: boolean; idempotencyKey?: string } = {},
) {
  let track;
  try {
    track = normalizeTrack(body);
  } catch {
    throw apiError(
      400,
      "invalid_parameters",
      "Check the public URL, language code, and track name.",
    );
  }
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        track.url,
        track.type,
        track.text_type,
        track.language_code,
        track.name,
        track.closed_captions ?? null,
        track.passthrough ?? null,
      ]),
    )
    .digest("hex");
  return transaction(async (db) => {
    const parent = await db.query(parentSql(Boolean(options.compatibleOnly)), [
      assetId,
      tenant,
    ]);
    if (!parent.rowCount) throw apiError(404, "not_found", "Video not found.");
    if (options.idempotencyKey) {
      // The parent lock serializes requests and deletion within this asset.
      const previous = (
        await db.query(
          "SELECT r.request_hash,t.id,t.status FROM text_track_requests r JOIN text_tracks t ON t.id=r.track_id WHERE r.asset_id=$1 AND r.idempotency_key=$2",
          [assetId, options.idempotencyKey],
        )
      ).rows[0];
      if (previous) {
        if (previous.request_hash !== hash)
          throw apiError(
            409,
            "idempotency_conflict",
            "The request has changed. Reopen the form to create another track.",
          );
        if (["deleted", "deleting"].includes(previous.status))
          throw apiError(
            410,
            "track_deleted",
            "This track has already been deleted. Reopen the form to create another.",
          );
        return (
          await db.query("SELECT compatible_track_data($1) AS data", [
            previous.id,
          ])
        ).rows[0].data;
      }
    }
    if (parent.rows[0].status !== "ready")
      throw apiError(
        400,
        "invalid_parameters",
        "Wait until the video is ready before adding tracks.",
      );
    const current = await db.query(
      "SELECT name FROM text_tracks WHERE asset_id=$1 AND track_type=$2 AND status NOT IN ('deleted','deleting')",
      [assetId, track.type],
    );
    if (track.type === "audio")
      await assertAudioTrackSlot(
        db,
        assetId,
        parent.rows[0].media_tracks,
        track.name,
      );
    if (current.rows.some((t) => t.name === track.name))
      throw apiError(
        400,
        "invalid_parameters",
        "A track with that name already exists. Use a different name.",
      );
    const [id] = await insertTextTracks(db, assetId, [track]);
    if (options.idempotencyKey)
      await db.query(
        "INSERT INTO text_track_requests(asset_id,idempotency_key,request_hash,track_id) VALUES($1,$2,$3,$4)",
        [assetId, options.idempotencyKey, hash, id],
      );
    return (await db.query("SELECT compatible_track_data($1) AS data", [id]))
      .rows[0].data;
  });
}
export async function updateTextTrack(
  tenant: string,
  assetId: string,
  trackId: string,
  patch: TrackPatch,
  compatibleOnly = false,
  nativeKind: "text" | "audio" = "text",
) {
  return transaction(async (db) => {
    const parent = await db.query(parentSql(compatibleOnly), [assetId, tenant]);
    if (!parent.rowCount) throw apiError(404, "not_found", "Video not found.");
    if (compatibleOnly || nativeKind === "audio") {
      const primary = await patchPrimaryAudio(
        db,
        assetId,
        parent.rows[0].media_tracks,
        trackId,
        patch,
      );
      if (primary) return primary;
    }
    const current = (
      await db.query(
        "SELECT * FROM text_tracks WHERE id=$1 AND asset_id=$2 AND status NOT IN ('deleted','deleting') FOR UPDATE",
        [trackId, assetId],
      )
    ).rows[0];
    if (!current || (!compatibleOnly && current.track_type !== nativeKind))
      throw apiError(404, "not_found", "Track not found.");
    let next;
    try {
      next = normalizeTrack({
        type: current.track_type,
        url: "https://example.com/metadata",
        ...(current.track_type === "text"
          ? { text_type: current.text_type }
          : {}),
        language_code: current.language_code,
        name: current.name,
        ...(current.closed_captions === null
          ? {}
          : { closed_captions: current.closed_captions }),
        passthrough: current.passthrough ?? undefined,
        ...patch,
      } as TrackRequest);
    } catch {
      throw apiError(
        400,
        "invalid_parameters",
        "Check the track language and details.",
      );
    }
    const duplicate = await db.query(
      "SELECT id FROM text_tracks WHERE asset_id=$1 AND id<>$2 AND name=$3 AND track_type=$4 AND status NOT IN ('deleted','deleting')",
      [assetId, trackId, next.name, current.track_type],
    );
    if (duplicate.rowCount)
      throw apiError(
        400,
        "invalid_parameters",
        "A track with that name already exists. Use a different name.",
      );
    if (
      current.track_type === "audio" &&
      parent.rows[0].media_tracks.some(
        (t: Record<string, unknown>) =>
          t.type === "audio" &&
          t.primary === true &&
          (t.name ?? "Default") === next.name,
      )
    )
      throw apiError(
        400,
        "invalid_parameters",
        "Audio track names must be unique.",
      );
    await db.query(
      "UPDATE text_tracks SET language_code=$2,name=$3,closed_captions=$4,passthrough=$5 WHERE id=$1",
      [
        trackId,
        next.language_code,
        next.name,
        next.closed_captions ?? null,
        next.passthrough ?? null,
      ],
    );
    // No track.updated event exists in the frozen contract.
    return (
      await db.query("SELECT compatible_track_data($1) AS data", [trackId])
    ).rows[0].data;
  });
}
export async function deleteTextTrack(
  tenant: string,
  assetId: string,
  trackId: string,
  compatibleOnly = false,
  nativeKind: "text" | "audio" = "text",
) {
  await transaction(async (db) => {
    const parent = await db.query(parentSql(compatibleOnly), [assetId, tenant]);
    if (!parent.rowCount) throw apiError(404, "not_found", "Video not found.");
    if (
      (compatibleOnly || nativeKind === "audio") &&
      primaryAudio(parent.rows[0].media_tracks, trackId)
    )
      throw apiError(
        400,
        "invalid_parameters",
        "The primary audio track cannot be deleted.",
      );
    if (
      !compatibleOnly &&
      (
        await db.query(
          "SELECT 1 FROM text_tracks WHERE id=$1 AND asset_id=$2 AND track_type<>$3",
          [trackId, assetId, nativeKind],
        )
      ).rowCount
    )
      throw apiError(404, "not_found", "Track not found.");
    const result = await db.query(
      "UPDATE text_tracks SET status='deleting',source_url=NULL,generation=generation+1 WHERE id=$1 AND asset_id=$2 AND status NOT IN ('deleted','deleting') RETURNING generation",
      [trackId, assetId],
    );
    if (!result.rowCount) {
      const existing = await db.query(
        "SELECT id FROM text_tracks WHERE id=$1 AND asset_id=$2",
        [trackId, assetId],
      );
      if (!compatibleOnly && existing.rowCount) return; // Safe panel retry after a lost DELETE response.
      throw apiError(404, "not_found", "Track not found.");
    }
    await db.query(
      "UPDATE uploads SET status='cancelled' WHERE track_id=$1 AND status<>'expired'",
      [trackId],
    );
    await trackEvent(db, trackId, "video.asset.track.deleted");
    await db.query(
      "INSERT INTO track_outbox(track_id,kind,generation) VALUES($1,'track-cleanup',$2)",
      [trackId, result.rows[0].generation],
    );
  });
}
