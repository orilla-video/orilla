import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { StaticRequest } from "../../contracts/mux.js";

export function validateStaticRequests(
  requests: StaticRequest[],
  mp4Support?: string,
) {
  if (requests.length && mp4Support !== undefined)
    return "mp4_support and static_renditions cannot be combined.";
  const resolutions = requests.map((r) => r.resolution);
  if (new Set(resolutions).size !== resolutions.length)
    return "Each static resolution can be requested once.";
  if (
    resolutions.includes("highest") &&
    resolutions.some((r) => r !== "highest" && r !== "audio-only")
  )
    return "highest cannot be combined with explicit video resolutions.";
}
export async function renditionEvent(
  db: PoolClient,
  id: string,
  event: string,
) {
  // Individual rendition payload; object identity is our documented local convention.
  await db.query(
    `SELECT queue_compatible_event(a.tenant_id,$2,'asset',a.id::text,
    compatible_static_data(r.id) || jsonb_build_object('asset_id',a.id) ||
    CASE WHEN $2='video.asset.static_rendition.deleted' THEN jsonb_build_object('status','deleted')
      WHEN r.error_code IS NOT NULL THEN jsonb_build_object('error',jsonb_build_object('type','video','messages',jsonb_build_array(r.error_code)))
      ELSE '{}'::jsonb END)
    FROM static_renditions r JOIN assets a ON a.id=r.asset_id WHERE r.id=$1`,
    [id, event],
  );
}
/** Caller holds the parent asset lock (or just inserted it). */
export async function insertRenditions(
  db: PoolClient,
  assetId: string,
  requests: StaticRequest[],
) {
  const ids: string[] = [];
  for (const request of requests) {
    const id = randomUUID();
    const name =
      request.resolution === "audio-only"
        ? "audio.m4a"
        : `${request.resolution}.mp4`;
    await db.query(
      "INSERT INTO static_renditions(id,asset_id,resolution,name,passthrough) VALUES($1,$2,$3,$4,$5)",
      [id, assetId, request.resolution, name, request.passthrough ?? null],
    );
    await db.query(
      "INSERT INTO rendition_outbox(rendition_id,kind,generation) VALUES($1,'static-render',1)",
      [id],
    );
    await renditionEvent(db, id, "video.asset.static_rendition.created");
    ids.push(id);
  }
  return ids;
}
