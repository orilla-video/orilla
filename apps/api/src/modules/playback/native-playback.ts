import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import type { Asset } from "../../../../../packages/core/types.js";
import type { ClipWindow } from "../../../../../packages/core/assets/instant-clips.js";
import { isAudioOnly } from "../../../../../packages/core/assets/media.js";
import { playbackAudioTracks } from "../assets/audio-descriptor.js";
import { playbackAnalytics } from "../analytics/playback.js";
import { apiError } from "../../shared/auth.js";

/** Shared administrative/viewer descriptor; no administrative metadata is exposed. */
export async function nativePlaybackDescriptor(
  a: Asset,
  token: string,
  expiresAt: string,
  clip?: ClipWindow,
) {
  const base = `${config.publicUrl}/media/${a.playback_id}/${a.generation}`;
  const query = `?token=${encodeURIComponent(token)}`;
  const tracks = await pool.query(
    "SELECT id,name,language_code,text_type FROM text_tracks WHERE asset_id=$1 AND track_type='text' AND status='ready' ORDER BY created_at,id",
    [a.id],
  );
  const audioTracks = await playbackAudioTracks(a.id);
  const analytics = await playbackAnalytics(a.tenant_id, a.id, a.title);
  if (
    !(
      await pool.query(
        "SELECT 1 FROM assets WHERE id=$1 AND tenant_id=$2 AND playback_id=$3 AND generation=$4 AND status='ready'",
        [a.id, a.tenant_id, a.playback_id, a.generation],
      )
    ).rowCount
  )
    throw apiError(404, "not_found", "Playback not available.");
  const time = clip
    ? Math.min(Number(a.duration) - 0.001, (clip.start + clip.end) / 2)
    : (a.compat_settings.thumbnail_time ?? Number(a.duration) / 2);
  return {
    audioTracks,
    ...analytics,
    playbackId: a.playback_id,
    embedUrl: `${config.publicUrl}/embed/${a.playback_id}?native-token=${encodeURIComponent(token)}`,
    url: `${base}/master.m3u8${query}`,
    expiresAt,
    ...(clip ? { clip } : {}),
    ...(!isAudioOnly(a)
      ? {
          posterUrl: `${base}/images/thumbnail.jpg${query}&width=640&time=${time}`,
          ...(!clip ? { fallbackPosterUrl: `${base}/poster.jpg${query}` } : {}),
          storyboardUrl: `${base}/images/storyboard.json${query}`,
        }
      : {}),
    textTracks: tracks.rows.map((t) => ({
      ...t,
      url: `${base}/text/${t.id}.vtt${query}`,
    })),
  };
}
