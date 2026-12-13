import { initialOverlays } from "./overlays.js";
import { languageTag, languageName } from "./language.js";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type {
  TextTrackRequest,
  AudioTrackRequest,
  AssetSettings,
  TrackRequest,
} from "../../contracts/mux.js";
import { validateSourceUrl } from "../../media/processing/ingest.js";
export function normalizePrimaryAudio(input: {
  language_code?: unknown;
  name?: unknown;
}) {
  const language =
    input.language_code === undefined
      ? undefined
      : languageTag(input.language_code);
  const name =
    input.name === undefined
      ? language
        ? languageName(language)
        : undefined
      : input.name;
  if (
    name !== undefined &&
    (typeof name !== "string" ||
      !name ||
      name.length > 256 ||
      /["\x00-\x1f\x7f]/.test(name))
  )
    throw new Error("Invalid primary audio name.");
  return {
    ...(language === undefined ? {} : { language_code: language }),
    ...(name === undefined ? {} : { name: name as string }),
  };
}

export function normalizeTrackMetadata<
  T extends Omit<TextTrackRequest, "url"> | Omit<AudioTrackRequest, "url">,
>(request: T): T & { name: string } {
  const language = languageTag(request.language_code);
  const name = request.name ?? languageName(language);
  if (!name || name.length > 256 || /["\x00-\x1f\x7f]/.test(name))
    throw new Error("Invalid track name.");
  if (request.text_type === "chapters" && request.closed_captions !== undefined)
    throw new Error("closed_captions applies to subtitles only.");
  if (
    request.type === "audio" &&
    (request.text_type !== undefined || request.closed_captions !== undefined)
  )
    throw new Error("Text options do not apply to audio.");
  return { ...request, language_code: language, name } as T & {
    name: string;
  };
}
export function normalizeTrack<T extends TrackRequest>(
  request: T,
): T & { name: string } {
  const metadata = normalizeTrackMetadata(request),
    url = validateSourceUrl(request.url).href;
  return {
    ...request,
    url,
    language_code: metadata.language_code,
    name: metadata.name,
  } as T & { name: string };
}
export function initialTextTracks(inputs: AssetSettings["inputs"] = []) {
  initialOverlays(inputs);
  const tracks = inputs.flatMap((input, index) => {
    if ("overlay_settings" in input) return [];
    if (!("type" in input)) {
      if (index !== 0) throw new Error("Only the first input may be empty.");
      normalizePrimaryAudio(input);
      return [];
    }
    return [normalizeTrack(input as TextTrackRequest)];
  });
  if (new Set(tracks.map((t) => t.name)).size !== tracks.length)
    throw new Error("Text track names must be unique.");
  return tracks;
}
export function initialPrimaryAudio(inputs: AssetSettings["inputs"] = []) {
  const first = inputs[0];
  return first && !("type" in first) && !("overlay_settings" in first)
    ? normalizePrimaryAudio(first)
    : {};
}
export function publicAssetSettings(settings: AssetSettings): AssetSettings {
  const { inputs: _inputs, ...rest } = settings;
  return rest; // Never serialize caption source URLs into events/responses.
}
export async function trackEvent(db: PoolClient, id: string, type: string) {
  await db.query(
    `SELECT queue_compatible_event(a.tenant_id,$2,'asset',a.id::text,
    compatible_track_data(t.id)||jsonb_build_object('asset_id',a.id)||
    CASE WHEN t.error_code IS NOT NULL THEN jsonb_build_object('error',jsonb_build_object('type','download_failed','messages',jsonb_build_array(t.error_code))) ELSE '{}'::jsonb END)
    FROM text_tracks t JOIN assets a ON a.id=t.asset_id WHERE t.id=$1 AND a.mux_managed`,
    [id, type],
  );
}
/** Parent is newly inserted or locked by the caller. */
export async function insertTextTracks(
  db: PoolClient,
  assetId: string,
  tracks: TrackRequest[],
) {
  const ids: string[] = [];
  for (const track of tracks) {
    const id = randomUUID();
    await db.query(
      `INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,closed_captions,passthrough,source_url,track_type,is_internal_source)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,false)`,
      [
        id,
        assetId,
        track.text_type,
        track.language_code,
        track.name,
        track.closed_captions ?? null,
        track.passthrough ?? null,
        track.url,
        track.type,
      ],
    );
    await db.query(
      "INSERT INTO track_outbox(track_id,kind,generation) VALUES($1,'track-ingest',1)",
      [id],
    );
    await trackEvent(db, id, "video.asset.track.created");
    await db.query(
      "UPDATE assets SET input_info=COALESCE(input_info,'[{}]'::jsonb)||jsonb_build_array(jsonb_build_object('settings',$2::jsonb,'track_id',$3::text)) WHERE id=$1",
      [assetId, JSON.stringify(track), id],
    );
    ids.push(id);
  }
  return ids;
}
