import type { PoolClient } from "pg";
import {
  languageTag,
  languageName,
} from "../../../../../packages/core/assets/language.js";
import { apiError } from "../../shared/auth.js";
import type { TrackPatch } from "../tracks/track-service.js";
import { normalizePrimaryAudio } from "../../../../../packages/core/assets/tracks.js";
export function validatePrimaryAudioInput(input: unknown) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    ("type" in input && input.type === "text")
  )
    return;
  try {
    normalizePrimaryAudio(input as { language_code?: unknown; name?: unknown });
  } catch {
    throw apiError(
      400,
      "invalid_parameters",
      "Invalid primary audio metadata.",
    );
  }
}
export function primaryAudio(tracks: Record<string, unknown>[], id: string) {
  return tracks.find(
    (t) => t.id === id && t.type === "audio" && t.primary === true,
  );
}
export async function patchPrimaryAudio(
  db: PoolClient,
  assetId: string,
  tracks: Record<string, unknown>[],
  id: string,
  patch: TrackPatch,
) {
  const current = primaryAudio(tracks, id);
  if (!current) return;
  if (patch.closed_captions !== undefined || patch.passthrough !== undefined)
    throw apiError(
      400,
      "invalid_parameters",
      "Primary audio accepts language and name only.",
    );
  let language: string | undefined, name: string;
  try {
    const supplied = patch.language_code ?? current.language_code;
    language = supplied === undefined ? undefined : languageTag(supplied);
    name =
      patch.name ??
      (typeof current.name === "string"
        ? current.name
        : language
          ? languageName(language)
          : "Default");
    if (
      typeof name !== "string" ||
      !name ||
      name.length > 256 ||
      /["\x00-\x1f\x7f]/.test(name)
    )
      throw new Error("name");
  } catch {
    throw apiError(
      400,
      "invalid_parameters",
      "Invalid primary audio metadata.",
    );
  }
  const duplicate = await db.query(
    "SELECT 1 FROM text_tracks WHERE asset_id=$1 AND track_type='audio' AND name=$2 AND status NOT IN ('deleted','deleting')",
    [assetId, name],
  );
  if (duplicate.rowCount)
    throw apiError(
      400,
      "invalid_parameters",
      "Audio track names must be unique.",
    );
  const next = {
    ...current,
    name,
    ...(language === undefined ? {} : { language_code: language }),
  };
  await db.query("UPDATE assets SET media_tracks=$2 WHERE id=$1", [
    assetId,
    JSON.stringify(tracks.map((t) => (t.id === id ? next : t))),
  ]);
  return next;
}
