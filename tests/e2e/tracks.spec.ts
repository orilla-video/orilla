import { test, expect } from "@playwright/test";
import { hlsFixture } from "./fixtures/hls-package.js";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Mux from "@mux/ts";
import { SignJWT, importPKCS8 } from "jose";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import {
  deletePrefix,
  s3,
} from "../../packages/core/infrastructure/storage.js";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { config } from "../../packages/core/infrastructure/config.js";

test("real caption worker downloads a public WebVTT and hls.js displays synchronized signed cues", async ({
  page,
  request,
}) => {
  const tenant = randomUUID(),
    tokenId = randomUUID(),
    tokenSecret = randomBytes(32).toString("hex");
  const dir = await mkdtemp(join(tmpdir(), "caption-browser-"));
  let assetId: string | undefined;
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Temporary caption browser test",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      tokenId,
      hashSecret(tokenSecret),
      tenant,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  const sdk = new Mux({
    tokenId,
    tokenSecret,
    baseURL: config.publicUrl,
    maxRetries: 0,
  });
  try {
    const path = join(dir, "source.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30",
      "-t",
      "29",
      "-c:v",
      "libx264",
      "-threads",
      "2",
      path,
    ]);
    const start = Date.now();
    const upload = await sdk.video.uploads.create({
      cors_origin: "*",
      new_asset_settings: {
        playback_policies: ["signed"],
        inputs: [
          {},
          {
            url: "https://tears-of-steel-subtitles.s3.amazonaws.com/tears-en.vtt",
            type: "text",
            text_type: "subtitles",
            language_code: "en",
            name: "English",
            closed_captions: true,
          },
        ],
      },
    });
    const put = await request.put(upload.url!, {
      data: await readFile(path),
      headers: { "content-type": "application/octet-stream" },
    });
    expect(put.status()).toBe(200);
    assetId = (await sdk.video.uploads.retrieve(upload.id)).asset_id!;
    await expect
      .poll(
        async () => {
          const a = await sdk.video.assets.retrieve(assetId!);
          return [
            a.status,
            a.tracks?.find((t) => t.type === "text")?.status,
          ].join(":");
        },
        { timeout: 90000 },
      )
      .toBe("ready:ready");
    const asset = await sdk.video.assets.retrieve(assetId),
      track = asset.tracks!.find((t) => t.type === "text")!,
      id = asset.playback_ids![0].id;
    const key = await sdk.system.signingKeys.create(),
      privateKey = await importPKCS8(
        Buffer.from(key.private_key!, "base64").toString(),
        "RS256",
      );
    const token = await new SignJWT({
      kid: key.id,
      default_subtitles_lang: "en",
    })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject(id)
      .setAudience("v")
      .setExpirationTime("5m")
      .sign(privateKey);
    const url = `${config.publicUrl}/stream/${id}.m3u8?token=${token}`;
    const sidecar = `${config.publicUrl}/stream/${id}/text/${track.id}.vtt?token=${token}`;
    expect((await request.get(sidecar.split("?")[0])).status()).toBe(401);
    expect((await request.get(sidecar)).status()).toBe(200);
    await page.goto("/");
    await page.evaluate(() => {
      document.body.innerHTML =
        '<video id="video" controls muted style="width:640px"></video>';
    });
    await page.addScriptTag({ path: hlsFixture("hls.min.js") });
    await page.evaluate((url) => {
      const runtime = window as unknown as {
        Hls: new () => any;
        captionPlayer: any;
      };
      const hls = new runtime.Hls();
      runtime.captionPlayer = hls;
      hls.loadSource(url);
      hls.attachMedia(document.querySelector("video"));
    }, url);
    const video = page.locator("video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), {
        timeout: 20000,
      })
      .toBeGreaterThanOrEqual(2);
    await expect
      .poll(() =>
        video.evaluate((v: HTMLVideoElement) =>
          Array.from(v.textTracks).some(
            (t) => t.language === "en" && t.mode === "showing",
          ),
        ),
      )
      .toBe(true);
    await expect
      .poll(
        () =>
          video.evaluate((v: HTMLVideoElement) =>
            Array.from(v.textTracks).reduce(
              (n, t) => n + (t.cues?.length ?? 0),
              0,
            ),
          ),
        { timeout: 20000 },
      )
      .toBeGreaterThan(1);
    await video.evaluate((v: HTMLVideoElement) => {
      v.currentTime = 23.5;
    });
    await expect
      .poll(() =>
        video.evaluate((v: HTMLVideoElement) =>
          Array.from(v.textTracks)
            .flatMap((t) =>
              Array.from(t.activeCues ?? []).map((c) => (c as VTTCue).text),
            )
            .join(" "),
        ),
      )
      .toContain("You're a jerk, Thom.");
    const cue = await video.evaluate((v: HTMLVideoElement) => {
      const c = Array.from(v.textTracks).find((t) => t.language === "en")!
        .cues![0] as VTTCue;
      return { start: c.startTime, end: c.endTime };
    });
    expect(cue.start).toBeCloseTo(23, 1);
    expect(cue.end).toBeCloseTo(24.5, 1);
    await page.screenshot({ path: ".local/captions-playback.png" });
    await sdk.video.assets.updateTrack(assetId, track.id!, {
      name: "English SDH",
    });
    expect((await request.get(url)).status()).toBe(200);
    expect(await (await request.get(url)).text()).toContain(
      'NAME="English SDH"',
    );
    await sdk.video.assets.deleteTrack(assetId, track.id!);
    expect((await request.get(sidecar)).status()).toBe(404);
    expect(await (await request.get(url)).text()).not.toContain(
      "TYPE=SUBTITLES",
    );
    await sdk.video.assets.delete(assetId);
    await expect
      .poll(
        async () =>
          (await pool.query("SELECT status FROM assets WHERE id=$1", [assetId]))
            .rows[0]?.status,
        { timeout: 30000 },
      )
      .toBe("deleted");
    expect(
      (
        await s3.send(
          new ListObjectsV2Command({
            Bucket: config.bucket,
            Prefix: `assets/${assetId}/`,
          }),
        )
      ).Contents ?? [],
    ).toEqual([]);
    await writeFile(
      test.info().outputPath("text-tracks-runtime.json"),
      JSON.stringify(
        {
          checkedAt: new Date().toISOString(),
          scope:
            "Own HTTP API, actual pg-boss/outbox/worker, public HTTPS WebVTT from Mux guide, Chromium hls.js; not authenticated Mux parity.",
          elapsedMs: Date.now() - start,
          defaultLanguage: "en",
          activeCueTiming: cue,
          signedSidecar: true,
          metadataUpdated: true,
          deletedTrackRevoked: true,
          parentStorageEmpty: true,
        },
        null,
        2,
      ) + "\n",
    );
  } finally {
    if (assetId) {
      await sdk.video.assets.delete(assetId).catch(() => {});
      await deletePrefix(`assets/${assetId}/`);
      for (const table of ["job_outbox", "asset_events"])
        await pool.query(`DELETE FROM ${table} WHERE asset_id=$1`, [assetId]);
      await pool.query("DELETE FROM assets WHERE id=$1", [assetId]);
    }
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
  }
});
