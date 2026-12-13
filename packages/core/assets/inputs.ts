import type { PoolClient } from "pg";
import type { AssetSettings, TextTrackRequest } from "../../contracts/mux.js";
export interface InputFile {
  container_format?: string;
  tracks?: Array<{
    type: string;
    duration?: number;
    encoding?: string;
    width?: number;
    height?: number;
    frame_rate?: number;
    channels?: number;
    sample_rate?: number;
    sample_size?: number;
  }>;
}
export interface StoredInputInfo {
  settings?: Record<string, unknown>;
  file?: InputFile;
  track_id?: string;
}
/** Private original-input history; deliberately separate from public asset/event settings. */
export async function recordInitialInputs(
  db: PoolClient,
  assetId: string,
  main: Record<string, unknown>,
  tracks: Array<TextTrackRequest | Record<string, unknown>> = [],
  ids: string[] = [],
  ordered?: AssetSettings["inputs"],
) {
  const entries = tracks.map((settings, i) => ({
    settings: { ...settings },
    track_id: ids[i],
  }));
  let trackIndex = 0;
  const additional = ordered
    ? ordered.flatMap((input): StoredInputInfo[] =>
        "overlay_settings" in input
          ? [{ settings: { ...input } }]
          : "type" in input && (input.type === "text" || input.type === "audio")
            ? [entries[trackIndex++]]
            : [],
      )
    : entries;
  const inputs: StoredInputInfo[] = [{ settings: main }, ...additional];
  await db.query("UPDATE assets SET input_info=$2 WHERE id=$1", [
    assetId,
    JSON.stringify(inputs),
  ]);
}
/** Caller owns the parent lock and has fenced the winning media publication. */
export async function publishInputFile(
  db: PoolClient,
  assetId: string,
  file: InputFile,
) {
  await db.query(
    "UPDATE assets SET input_info=jsonb_set(COALESCE(input_info,'[{}]'::jsonb),'{0,file}',$2::jsonb,true) WHERE id=$1",
    [assetId, JSON.stringify(file)],
  );
}
export async function publishTextInputFile(
  db: PoolClient,
  assetId: string,
  trackId: string,
  file: InputFile,
) {
  await db.query(
    `UPDATE assets a SET input_info=(SELECT jsonb_agg(CASE WHEN entry->>'track_id'=$2 THEN entry||jsonb_build_object('file',$3::jsonb) ELSE entry END ORDER BY position)
 FROM jsonb_array_elements(a.input_info) WITH ORDINALITY AS inputs(entry,position)) WHERE a.id=$1 AND a.input_info IS NOT NULL`,
    [assetId, trackId, JSON.stringify(file)],
  );
}
