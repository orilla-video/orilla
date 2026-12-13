import { pool } from "../../../../../packages/core/infrastructure/db.js";
/** Stable authored identities let a player retain selection across metadata edits. */
export async function playbackAudioTracks(assetId: string) {
  const rows = (
    await pool.query<{
      id: string;
      name: string;
      language_code: string;
      primary: boolean;
    }>(
      `
    SELECT track->>'id' AS id,COALESCE(track->>'name','Default') AS name,
      COALESCE(track->>'language_code','') AS language_code,true AS "primary"
    FROM assets a CROSS JOIN LATERAL jsonb_array_elements(a.media_tracks) track
    WHERE a.id=$1 AND track->>'type'='audio' AND track->>'primary'='true'
    UNION ALL
    SELECT id::text,name,language_code,false FROM text_tracks
    WHERE asset_id=$1 AND track_type='audio' AND status='ready'
    ORDER BY "primary" DESC,id`,
      [assetId],
    )
  ).rows;
  // Older/silent assets may have no authored audio metadata. Keep their minimal
  // descriptor unchanged instead of advertising an empty, uninformative field.
  return rows.length ? rows : undefined;
}
