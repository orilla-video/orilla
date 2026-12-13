import { requestLegacyMP4 } from "../../../../../packages/core/assets/legacy-mp4.js";
import { requestMaster } from "../../../../../packages/core/assets/master.js";
import { recordInitialInputs } from "../../../../../packages/core/assets/inputs.js";
import {
  initialTextTracks,
  insertTextTracks,
  publicAssetSettings,
} from "../../../../../packages/core/assets/tracks.js";
import {
  insertRenditions,
  validateStaticRequests,
} from "../../../../../packages/core/assets/renditions.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import type { Asset } from "../../../../../packages/core/types.js";
import type { AssetSettings } from "../../../../../packages/contracts/mux.js";
import { validateSourceUrl } from "../../../../../packages/media/processing/ingest.js";
import { apiError } from "../../shared/auth.js";

export async function createImportedAsset(
  tenant: string,
  address: string,
  settings: AssetSettings,
  idempotencyKey?: string,
  mainInput?: Record<string, unknown>,
) {
  const error = validateStaticRequests(
    settings.static_renditions ?? [],
    settings.mp4_support,
  );
  if (error) throw apiError(400, "invalid_parameters", error);
  let tracks;
  try {
    tracks = initialTextTracks(settings.inputs);
  } catch {
    throw apiError(400, "invalid_parameters", "Invalid initial text tracks.");
  }
  let source: URL;
  try {
    source = validateSourceUrl(address);
  } catch {
    throw apiError(
      400,
      "invalid_parameters",
      "Use a public HTTP(S) URL without a username, password, or fragment.",
    );
  }
  const requestHash = createHash("sha256")
    .update(JSON.stringify([source.href, settings]))
    .digest("hex");
  return transaction(async (db) => {
    if (idempotencyKey) {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `import:${tenant}:${idempotencyKey}`,
      ]);
      const previous = await db.query(
        "SELECT request_hash,asset_id FROM asset_import_requests WHERE tenant_id=$1 AND idempotency_key=$2",
        [tenant, idempotencyKey],
      );
      if (previous.rowCount) {
        if (previous.rows[0].request_hash !== requestHash)
          throw apiError(
            409,
            "idempotency_conflict",
            "The request has changed. Start a new import.",
          );
        const asset = (
          await db.query<Asset>("SELECT * FROM assets WHERE id=$1", [
            previous.rows[0].asset_id,
          ])
        ).rows[0];
        if (["deleted", "deleting"].includes(asset.status))
          throw apiError(
            410,
            "asset_deleted",
            "This import has already been deleted. Start a new one.",
          );
        return asset;
      }
    }
    const id = randomUUID();
    const row = await db.query<Asset>(
      `INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,mux_managed,compat_settings,source_url)
      VALUES($1,$2,$3,$4,'remote-video','processing',$5,0,true,$6,$7) RETURNING *`,
      [
        id,
        tenant,
        randomUUID(),
        settings.meta?.title || "Imported video",
        `assets/${id}/source`,
        JSON.stringify(publicAssetSettings(settings)),
        source.href,
      ],
    );
    const policies = settings.playback_policies ?? [];
    for (const policy of typeof policies === "string" ? [policies] : policies)
      await db.query(
        "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,$3)",
        [randomBytes(24).toString("base64url"), id, policy],
      );
    const trackIds = await insertTextTracks(db, id, tracks);
    await recordInitialInputs(
      db,
      id,
      { ...(mainInput ?? {}), url: source.href },
      tracks,
      trackIds,
      settings.inputs,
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
        "INSERT INTO asset_import_requests(tenant_id,idempotency_key,request_hash,asset_id) VALUES($1,$2,$3,$4)",
        [tenant, idempotencyKey, requestHash, id],
      );
    return row.rows[0];
  });
}
export type MetadataUpdate = Pick<
  AssetSettings,
  "meta" | "passthrough" | "thumbnail_time"
>;
export async function updateAssetMetadata(
  tenant: string,
  id: string,
  patch: MetadataUpdate,
  compatibleOnly = false,
  resetThumbnail = false,
) {
  return transaction(async (db) => {
    const result = await db.query<Asset>(
      `SELECT * FROM assets WHERE id=$1 AND tenant_id=$2 AND status NOT IN ('deleted','deleting') ${compatibleOnly ? "AND mux_managed" : ""} FOR UPDATE`,
      [id, tenant],
    );
    if (!result.rowCount) throw apiError(404, "not_found", "Video not found.");
    const asset = result.rows[0],
      settings = { ...asset.compat_settings };
    if (patch.thumbnail_time !== undefined || resetThumbnail) {
      if (
        asset.status !== "ready" ||
        (!resetThumbnail &&
          (!Number.isFinite(patch.thumbnail_time) ||
            patch.thumbnail_time! < 0 ||
            patch.thumbnail_time! >= Number(asset.duration)))
      )
        throw apiError(
          400,
          "invalid_parameters",
          "Thumbnail time requires a ready video and a time within its duration.",
        );
      if (resetThumbnail) delete settings.thumbnail_time;
      else settings.thumbnail_time = patch.thumbnail_time;
    }
    // Patch named fields; omitted metadata survives concurrent edits to different fields.
    if (patch.meta) settings.meta = { ...settings.meta, ...patch.meta };
    if (patch.passthrough !== undefined)
      settings.passthrough = patch.passthrough;
    const title =
      patch.meta?.title === undefined
        ? asset.title
        : patch.meta.title || asset.filename;
    if (
      JSON.stringify(settings) === JSON.stringify(asset.compat_settings) &&
      title === asset.title
    )
      return asset;
    const updated = await db.query<Asset>(
      "UPDATE assets SET compat_settings=$3,title=$4 WHERE id=$1 AND tenant_id=$2 RETURNING *",
      [id, tenant, JSON.stringify(settings), title],
    );
    if (asset.mux_managed)
      await db.query(
        "SELECT queue_compatible_event($1,'video.asset.updated','asset',$2::text,compatible_asset_data($2::text::uuid))",
        [tenant, id],
      );
    return updated.rows[0];
  });
}

export async function deleteAsset(tenantId: string, id: string) {
  await transaction(async (db) => {
    const result = await db.query<Asset>(
      "SELECT * FROM assets WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
      [id, tenantId],
    );
    if (!result.rowCount) throw apiError(404, "NOT_FOUND", "Video not found.");
    const asset = result.rows[0];
    if (["deleting", "deleted"].includes(asset.status)) return;
    const generation = asset.generation + 1;
    await db.query(
      "UPDATE assets SET status='deleting',generation=$2 WHERE id=$1",
      [asset.id, generation],
    );
    await db.query(
      "UPDATE uploads SET status='cancelled' WHERE asset_id=$1 AND status IN ('creating','uploading')",
      [asset.id],
    );
    await db.query(
      "INSERT INTO asset_events(asset_id,generation,type) VALUES($1,$2,'deleting')",
      [asset.id, generation],
    );
    await db.query(
      "INSERT INTO job_outbox(kind,asset_id,generation) VALUES('cleanup',$1,$2) ON CONFLICT DO NOTHING",
      [asset.id, generation],
    );
  });
}
