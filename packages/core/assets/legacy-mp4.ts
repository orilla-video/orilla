import type { PoolClient } from "pg";
import type { AssetSettings } from "../../contracts/mux.js";
export type MP4Support = NonNullable<AssetSettings["mp4_support"]>;
export async function legacyMP4Event(
  db: PoolClient,
  assetId: string,
  event: string,
) {
  await db.query(
    "SELECT queue_compatible_event(tenant_id,$2,'asset',id::text,compatible_asset_data(id)) FROM assets WHERE id=$1 AND mux_managed",
    [assetId, event],
  );
}
/** Caller holds parent asset lock, or has just inserted it. */
export async function requestLegacyMP4(
  db: PoolClient,
  assetId: string,
  mode: MP4Support,
) {
  const parent = (
    await db.query("SELECT generation FROM assets WHERE id=$1", [assetId])
  ).rows[0];
  const current = (
    await db.query(
      "SELECT * FROM legacy_mp4_exports WHERE asset_id=$1 FOR UPDATE",
      [assetId],
    )
  ).rows[0];
  if (current?.mode === mode && current.asset_generation === parent.generation)
    return;
  const generation = current ? current.generation + 1 : 1;
  if (current && current.mode !== "none")
    await db.query(
      "INSERT INTO legacy_mp4_outbox(asset_id,kind,generation) VALUES($1,'legacy-mp4-cleanup',$2) ON CONFLICT DO NOTHING",
      [assetId, current.generation],
    );
  await db.query(
    `INSERT INTO legacy_mp4_exports(asset_id,mode,status,asset_generation,generation) VALUES($1,$2,$3,$4,$5)
  ON CONFLICT(asset_id) DO UPDATE SET mode=EXCLUDED.mode,status=EXCLUDED.status,asset_generation=EXCLUDED.asset_generation,generation=EXCLUDED.generation,output_prefix=NULL,files='[]',error_code=NULL`,
    [
      assetId,
      mode,
      mode === "none" ? "disabled" : "preparing",
      parent.generation,
      generation,
    ],
  );
  await db.query(
    "UPDATE assets SET compat_settings=jsonb_set(compat_settings,'{mp4_support}',to_jsonb($2::text)) WHERE id=$1",
    [assetId, mode],
  );
  if (mode !== "none") {
    await db.query(
      "INSERT INTO legacy_mp4_outbox(asset_id,kind,generation) VALUES($1,'legacy-mp4-render',$2) ON CONFLICT DO NOTHING",
      [assetId, generation],
    );
    await legacyMP4Event(
      db,
      assetId,
      "video.asset.static_renditions.preparing",
    );
  } else if (current?.mode !== "none" && current)
    await legacyMP4Event(db, assetId, "video.asset.static_renditions.deleted");
}
