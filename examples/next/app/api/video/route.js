import { createHash, timingSafeEqual } from "node:crypto";
import { Orilla } from "@orilla-video/sdk";

const digest = (text) => createHash("sha256").update(text).digest();
const json = (data, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

// This local example grants one uploader access to a dedicated public library.
export async function POST(request) {
  const {
    APP_ORIGIN,
    UPLOADER_PASS,
    ORILLA_URL,
    ORILLA_TOKEN_ID,
    ORILLA_TOKEN_SECRET,
  } = process.env;
  if (
    !APP_ORIGIN ||
    !UPLOADER_PASS ||
    UPLOADER_PASS.length < 32 ||
    !ORILLA_URL ||
    !ORILLA_TOKEN_ID ||
    !ORILLA_TOKEN_SECRET
  )
    return json({ error: "Configure the server." }, 503);
  if (
    request.headers.get("origin") !== APP_ORIGIN ||
    !timingSafeEqual(
      digest(request.headers.get("authorization") ?? ""),
      digest("Bearer " + UPLOADER_PASS),
    )
  )
    return json({ error: "Access denied." }, 403);

  const client = new Orilla({
    baseURL: ORILLA_URL,
    tokenId: ORILLA_TOKEN_ID,
    tokenSecret: ORILLA_TOKEN_SECRET,
  });
  const id = new URL(request.url).searchParams.get("id");
  try {
    if (id === null) {
      const session = await client.uploads.create({
        timeout: 900,
        cors_origin: APP_ORIGIN,
        new_asset_settings: { playback_policies: ["public"] },
      });
      return json({ id: session.id, url: session.url });
    }
    if (!/^[a-f0-9-]{36}$/.test(id))
      return json({ error: "Invalid upload." }, 400);
    const session = await client.uploads.retrieve(id);
    if (session.cors_origin !== APP_ORIGIN)
      return json({ error: "Access denied." }, 403);
    if (session.status === "waiting") return json({ status: "processing" });
    if (!session.asset_id)
      return json({ error: "Upload failed or expired." }, 409);
    const asset = await client.assets.retrieve(session.asset_id);
    if (asset.status === "preparing") return json({ status: "processing" });
    const playback = asset.playback_ids?.find((p) => p.policy === "public");
    if (asset.status !== "ready" || !playback)
      return json({ error: "Video unavailable." }, 409);
    return json({
      status: "ready",
      playbackId: playback.id,
      url: client.media.hlsURL(playback.id),
    });
  } catch {
    return json({ error: "Core could not complete the request." }, 502);
  }
}
