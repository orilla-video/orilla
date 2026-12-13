import { test, expect } from "@playwright/test";
import { hlsFixture } from "./fixtures/hls-package.js";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import Mux from "@mux/ts";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";

test("published SDK + UpChunk uploads a real MP4 and plays signed HLS", async ({
  page,
  request,
}) => {
  const workspace = JSON.parse(
    await readFile(".local/current-workspace.json", "utf8"),
  );
  const tokenId = randomUUID(),
    tokenSecret = randomBytes(32).toString("hex");
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      tokenId,
      hashSecret(tokenSecret),
      workspace.tenantId,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  const sdk = new Mux({
    tokenId,
    tokenSecret,
    baseURL: "http://127.0.0.1:4321",
    maxRetries: 0,
  });
  let assetId: string | undefined,
    keyId: string | undefined,
    uploadId: string | undefined;
  try {
    const identity = await sdk.system.utilities.whoami();
    expect(identity.environment_id).toBe(workspace.tenantId);
    expect(identity.access_token_name).toBe("API token");
    expect(identity.permissions).toEqual([
      "video:read",
      "video:write",
      "system:read",
      "system:write",
    ]);
    await mkdir(".local", { recursive: true, mode: 0o700 });
    const file = ".local/compatible-fixture.mp4";
    await runMediaProcess("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=854x480:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "8",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "2",
      "-c:a",
      "aac",
      file,
    ]);
    const upload = await sdk.video.uploads.create({
      cors_origin: "http://127.0.0.1:5178",
      new_asset_settings: {
        playback_policies: ["signed"],
        meta: { title: "SDK + UpChunk integration" },
      },
    });
    uploadId = upload.id;
    expect(upload.status).toBe("waiting");
    await page.goto("/");
    await page.evaluate(() => {
      document.body.innerHTML =
        '<input id="source" type="file"><video id="player" muted controls></video>';
    });
    await page.addScriptTag({
      path: "node_modules/@mux/upchunk/dist/upchunk.js",
    });
    await page.locator("#source").setInputFiles(file);
    const statuses: number[] = [];
    page.on("console", (message) => {
      if (message.type() === "error")
        console.log(
          "Browser:",
          message.text().replace(/\?[^\s"']+/g, "?[redacted]"),
        );
    });
    page.on("requestfailed", (req) =>
      console.log(
        "Request failed:",
        new URL(req.url()).pathname,
        req.failure()?.errorText,
      ),
    );
    page.on("response", (res) => {
      if (res.url().includes(`/upload/${upload.id}`))
        statuses.push(res.status());
    });
    await page.evaluate(
      (url) =>
        new Promise<void>((resolve, reject) => {
          const runtime = window as unknown as {
            UpChunk: {
              createUpload(options: unknown): {
                on(event: string, listener: (event: any) => void): void;
              };
            };
          };
          const file = (document.querySelector("#source") as HTMLInputElement)
            .files![0];
          const uploader = runtime.UpChunk.createUpload({
            endpoint: url,
            file,
            chunkSize: 256,
            dynamicChunkSize: false,
            attempts: 2,
          });
          uploader.on("success", () => resolve());
          uploader.on("error", (event) =>
            reject(new Error(JSON.stringify(event.detail))),
          );
        }),
      upload.url!,
    );
    expect(statuses).toContain(308);
    expect(statuses).toContain(200);
    await expect
      .poll(async () => {
        const current = await sdk.video.uploads.retrieve(upload.id);
        assetId = current.asset_id;
        return current.status;
      })
      .toBe("asset_created");
    await expect
      .poll(async () => (await sdk.video.assets.retrieve(assetId!)).status, {
        timeout: 90000,
      })
      .toBe("ready");
    const asset = await sdk.video.assets.retrieve(assetId!);
    const inputs = await sdk.video.assets.retrieveInputInfo(assetId!);
    expect(inputs[0]).toMatchObject({
      settings: {},
      file: {
        container_format: "mp4",
        tracks: [
          {
            type: "video",
            width: 854,
            height: 480,
            encoding: "h.264",
            frame_rate: 30,
          },
          { type: "audio", encoding: "aac", sample_rate: 48000, channels: 1 },
        ],
      },
    });
    expect(JSON.stringify(inputs).includes(upload.url!)).toBe(false);
    const playbackId = asset.playback_ids![0].id;
    const { data: key } = await sdk.post<{
      data: { id: string; private_key: string };
    }>("/video/v1/signing-keys");
    keyId = key.id;
    expect((await sdk.system.signingKeys.retrieve(key.id)).id).toBe(key.id);
    expect(await sdk.system.signingKeys.retrieve(key.id)).not.toHaveProperty(
      "private_key",
    );
    const token = await sdk.jwt.signPlaybackId(playbackId, {
      keyId: key.id,
      keySecret: key.private_key!,
      expiration: "5m",
    });
    const url = `http://127.0.0.1:4321/stream/${playbackId}.m3u8?token=${token}`;
    expect((await request.get(url.split("?")[0])).status()).toBe(401);
    expect((await request.get(url)).status()).toBe(200);
    await page.addScriptTag({ path: hlsFixture("hls.min.js") });
    await page.evaluate((url) => {
      const runtime = window as unknown as {
        Hls: new () => {
          loadSource(url: string): void;
          attachMedia(el: HTMLVideoElement): void;
        };
      };
      const player = new runtime.Hls();
      player.loadSource(url);
      player.attachMedia(document.querySelector("#player") as HTMLVideoElement);
    }, url);
    const video = page.locator("video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), {
        timeout: 20000,
      })
      .toBeGreaterThanOrEqual(2);
    await video.evaluate((v: HTMLVideoElement) => v.play());
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(1);
    await sdk.delete(`/video/v1/signing-keys/${key.id}`);
    keyId = undefined;
    await expect(sdk.system.signingKeys.retrieve(key.id)).rejects.toMatchObject(
      { status: 404 },
    );
    expect((await request.get(url)).status()).toBe(401);
    await sdk.video.assets.deletePlaybackId(asset.id, playbackId);
    expect((await request.get(url)).status()).toBe(404);
  } finally {
    if (assetId) await sdk.video.assets.delete(assetId).catch(() => {});
    else if (uploadId) await sdk.video.uploads.cancel(uploadId).catch(() => {});
    if (keyId) await sdk.system.signingKeys.delete(keyId).catch(() => {});
    await pool.query("DELETE FROM access_tokens WHERE id=$1", [tokenId]);
  }
});
