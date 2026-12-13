import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import {
  Orilla,
  signPlaybackToken,
  uploadFile,
} from "../../packages/sdk/dist/index.js";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import {
  deletePrefix,
  uploadFile as storeFile,
} from "../../packages/core/infrastructure/storage.js";
import { choose } from "./fixtures/player-controls.js";

test("public and restricted signed iframes decode only selected manifest qualities and retain captions", async ({
  page,
  request,
}) => {
  const tenant = randomUUID(),
    access = randomUUID(),
    secret = randomBytes(24).toString("hex"),
    dir = await mkdtemp(join(tmpdir(), "playback-modifiers-browser-"));
  const sdk = new Orilla({
    baseURL: config.publicUrl,
    tokenId: access,
    tokenSecret: secret,
  });
  let assetId: string | undefined;
  const parent = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<!doctype html><title>Playback modifiers</title><main></main>");
  });
  await new Promise<void>((resolve) => parent.listen(0, "127.0.0.1", resolve));
  const port = (parent.address() as { port: number }).port;
  const manifests: string[][] = [];
  const captions: Array<{ path: string; status: number; context: boolean }> =
    [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname.includes("/text/"))
      captions.push({
        path: url.pathname,
        status: response.status(),
        context: url.searchParams.has("embed-context"),
      });
  });
  page.on("response", async (response) => {
    const url = new URL(response.url());
    if (
      response.status() === 200 &&
      url.pathname.match(/^\/stream\/[^/]+\.m3u8$/)
    ) {
      const text = await response.text().catch(() => "");
      manifests.push(
        Array.from(text.matchAll(/RESOLUTION=(\d+x\d+)/g), (m) => m[1]),
      );
    }
  });
  const mount = async (url: string) => {
    await page.goto(`http://localhost:${port}/watch`);
    await page.evaluate((url) => {
      const iframe = document.createElement("iframe");
      iframe.id = "player";
      iframe.title = "Video";
      iframe.allow = "autoplay; fullscreen";
      iframe.src = url;
      iframe.style.width = "640px";
      iframe.style.height = "360px";
      document.querySelector("main")!.append(iframe);
    }, url);
  };
  try {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Playback modifiers browser",
    ]);
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [
        access,
        hashSecret(secret),
        tenant,
        ["video:read", "video:write", "system:read", "system:write"],
      ],
    );
    const source = join(dir, "source.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1280x720:rate=24",
      "-t",
      "5",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "1",
      source,
    ]);
    const upload = await sdk.uploads.create({
      cors_origin: config.webOrigin,
      new_asset_settings: { playback_policies: ["public"] },
    });
    await uploadFile(upload.url!, await readFile(source));
    assetId = (await sdk.uploads.retrieve(upload.id)).asset_id!;
    await expect
      .poll(async () => (await sdk.assets.retrieve(assetId!)).status, {
        timeout: 90000,
      })
      .toBe("ready");
    const asset = await sdk.assets.retrieve(assetId),
      publicId = asset.playback_ids![0].id;
    const track = randomUUID(),
      vtt = join(dir, "captions.vtt");
    await writeFile(
      vtt,
      "WEBVTT\n\n00:00:00.000 --> 00:00:04.000\nQuality caption\n",
    );
    await storeFile(`assets/${assetId}/fixture-captions/track.vtt`, vtt);
    await pool.query(
      "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,status,output_prefix) VALUES($1,$2,'subtitles','en','English','ready',$3)",
      [track, assetId, `assets/${assetId}/fixture-captions`],
    );
    const publicEmbed = new URL(
      sdk.media.embedURL(publicId, undefined, {
        maxResolution: "360p",
        renditionOrder: "desc",
      }),
    );
    publicEmbed.searchParams.set("autoplay", "true");
    publicEmbed.searchParams.set("muted", "true");
    await mount(publicEmbed.toString());
    let video = page.frameLocator("#player").locator("video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), {
        timeout: 30000,
      })
      .toBeGreaterThan(0.1);
    expect(await video.evaluate((v: HTMLVideoElement) => v.videoHeight)).toBe(
      360,
    );
    await expect.poll(() => manifests.length).toBe(1);
    expect(manifests[0]).toEqual(["640x360"]);
    const descriptor = await (
      await request.get(
        `${config.publicUrl}/playback/${publicId}?max_resolution=360p`,
      )
    ).json();
    const caption = await request.get(descriptor.textTracks[0].url);
    expect(caption.status()).toBe(200);
    expect(await caption.text()).toContain("Quality caption");
    const key = await sdk.signingKeys.create(),
      signed = await sdk.assets.createPlaybackId(assetId, "signed");
    const rule = await sdk.playbackRestrictions.create({
      referrer: { allowed_domains: ["localhost"] },
    });
    const token = await signPlaybackToken(signed.id, key, {
      expiresIn: 300,
      playbackRestrictionId: rule.id,
      playbackModifiers: {
        minResolution: "720p",
        maxResolution: "720p",
        renditionOrder: "desc",
      },
    });
    const signedEmbed = new URL(sdk.media.embedURL(signed.id, token));
    signedEmbed.searchParams.set("autoplay", "true");
    signedEmbed.searchParams.set("muted", "true");
    await mount(signedEmbed.toString());
    video = page.frameLocator("#player").locator("video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), {
        timeout: 30000,
      })
      .toBeGreaterThan(0.1);
    expect(await video.evaluate((v: HTMLVideoElement) => v.videoHeight)).toBe(
      720,
    );
    await expect.poll(() => manifests.length).toBe(2);
    expect(manifests[1]).toEqual(["1280x720"]);
    await video.evaluate((v: HTMLVideoElement) => {
      v.pause();
      v.currentTime = 1;
    });
    await choose(page.frameLocator("#player"), "Captions", "English");
    await expect
      .poll(
        () =>
          video.evaluate((v: HTMLVideoElement) =>
            Array.from(v.textTracks).flatMap((t) =>
              Array.from(t.cues ?? []).map((c) => (c as VTTCue).text),
            ),
          ),
        { timeout: 20000 },
      )
      .toContain("Quality caption");
    expect(
      captions.some(
        (c) =>
          c.path === `/stream/${signed.id}/text/${track}.vtt` &&
          c.status === 200 &&
          c.context,
      ),
    ).toBe(true);
    const bad = await request.get(
      sdk.media.hlsURL(signed.id, token) + "&max_resolution=360p",
      { headers: { referer: `http://localhost:${port}/` } },
    );
    expect(bad.status()).toBe(400);
    await sdk.playbackRestrictions.delete(rule.id);
    expect(
      (
        await request.get(sdk.media.hlsURL(signed.id, token), {
          headers: { referer: `http://localhost:${port}/` },
        })
      ).status(),
    ).toBe(403);
  } finally {
    await page.close();
    if (assetId) {
      await sdk.assets.delete(assetId);
      await expect
        .poll(
          async () =>
            (
              await pool.query("SELECT status FROM assets WHERE id=$1", [
                assetId,
              ])
            ).rows[0]?.status,
          { timeout: 60000 },
        )
        .toBe("deleted");
      await deletePrefix(`assets/${assetId}/`);
      for (const table of ["job_outbox", "asset_events"])
        await pool.query(`DELETE FROM ${table} WHERE asset_id=$1`, [assetId]);
      await pool.query("DELETE FROM assets WHERE id=$1", [assetId]);
    }
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => parent.close(() => resolve()));
  }
});
