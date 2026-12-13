import { nativePlaybackDescriptor } from "../playback/native-playback.js";
import { loadClipWindow } from "./instant-clips.js";
import { createPlaybackSigner } from "../../../../../packages/core/assets/playback.js";
import type { Asset } from "../../../../../packages/core/types.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { apiError } from "../../shared/auth.js";

const signer = createPlaybackSigner(config.signingSecret);

export async function issueAssetPlayback(asset: Asset, body: unknown) {
  if (asset.status !== "ready")
    throw apiError(409, "NOT_READY", "The video is not available yet.");
  if (
    body !== undefined &&
    (!body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.entries(body).some(
        ([key, value]) =>
          !["asset_start_time", "asset_end_time"].includes(key) ||
          typeof value !== "number",
      ))
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Use numeric asset_start_time / asset_end_time.",
    );
  const clip = await loadClipWindow(
    asset,
    (body ?? {}) as Record<string, unknown>,
  );
  const ttl = Math.max(3600, Math.ceil(asset.duration ?? 0) + 600);
  const token = await signer.sign(
    {
      assetId: asset.id,
      tenantId: asset.tenant_id,
      playbackId: asset.playback_id,
      generation: asset.generation,
      ...(clip ? { clip } : {}),
    },
    ttl,
  );
  return nativePlaybackDescriptor(
    asset,
    token,
    new Date(Date.now() + ttl * 1000).toISOString(),
    clip,
  );
}
