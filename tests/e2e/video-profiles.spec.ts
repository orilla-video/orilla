import { createServer } from "node:http";
import { test, expect } from "@playwright/test";
import { hlsFixture } from "./fixtures/hls-package.js";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Mux from "@mux/ts";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";

test("4K60 upload traverses the queue and plays the highest HLS representation in Chromium", async ({
  page,
  request,
}) => {
  test.setTimeout(240000);
  const tenant = randomUUID(),
    tokenId = randomUUID(),
    secret = randomBytes(24).toString("hex");
  const dir = await mkdtemp(join(tmpdir(), "profile-browser-"));
  let assetId: string | undefined;
  const sdk = new Mux({
    tokenId,
    tokenSecret: secret,
    baseURL: config.publicUrl,
    maxRetries: 0,
  });
  const host = createServer();
  try {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Video profile browser test",
    ]);
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [tokenId, hashSecret(secret), tenant, ["video:read", "video:write"]],
    );
    const source = join(dir, "4k60.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:size=3840x2160:rate=60",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "2",
      source,
    ]);
    const upload = await sdk.video.uploads.create({
      cors_origin: "*",
      new_asset_settings: {
        max_resolution_tier: "2160p",
        playback_policies: ["public"],
      },
    });
    expect(
      (
        await request.put(upload.url!, {
          data: await readFile(source),
          headers: { "content-type": "video/mp4" },
        })
      ).status(),
    ).toBe(200);
    assetId = (await sdk.video.uploads.retrieve(upload.id!)).asset_id!;
    await expect
      .poll(async () => (await sdk.video.assets.retrieve(assetId!)).status, {
        timeout: 150000,
      })
      .toBe("ready");
    const asset = await sdk.video.assets.retrieve(assetId);
    expect(asset).toMatchObject({
      resolution_tier: "2160p",
      max_stored_frame_rate: 60,
    });
    const url = `${config.publicUrl}/stream/${asset.playback_ids![0].id}.m3u8`;
    // Exercise the installed production hls.js against real API/S3 renditions. Explicit
    // startLevel prevents ABR bandwidth heuristics from choosing a smaller test rendition.
    const module = await readFile(hlsFixture("hls.mjs"));
    host.on("request", (req, res) => {
      if (req.url === "/hls.mjs") {
        res.writeHead(200, { "Content-Type": "text/javascript" });
        res.end(module);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        `<!doctype html><video muted controls></video><script type="module">import Hls from '/hls.mjs';const hls=new Hls({startLevel:5});hls.loadSource(${JSON.stringify(url)});hls.attachMedia(document.querySelector('video'));</script>`,
      );
    });
    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(
      `http://127.0.0.1:${(host.address() as { port: number }).port}`,
    );
    const video = page.locator("video");

    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), {
        timeout: 30000,
      })
      .toBeGreaterThanOrEqual(2);
    expect(
      await video.evaluate((v: HTMLVideoElement) => [
        v.videoWidth,
        v.videoHeight,
      ]),
    ).toEqual([3840, 2160]);
    expect(
      await video.evaluate((v: HTMLVideoElement) => v.duration),
    ).toBeCloseTo(2, 1);
    await video.evaluate((v: HTMLVideoElement) => v.play());
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), {
        timeout: 10000,
      })
      .toBeGreaterThan(0.5);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.ended), {
        timeout: 10000,
      })
      .toBe(true);
    expect(await video.evaluate((v: HTMLVideoElement) => v.error)).toBeNull();
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    host.closeAllConnections();
    if (host.listening)
      await new Promise<void>((resolve) => host.close(() => resolve()));
    if (assetId) {
      await sdk.video.assets.delete(assetId);
      await expect
        .poll(
          async () =>
            (
              await pool.query("SELECT status FROM assets WHERE id=$1", [
                assetId,
              ])
            ).rows[0]?.status,
          { timeout: 30000 },
        )
        .toBe("deleted");
      await deletePrefix(`assets/${assetId}/`);
    }
    await pool.query("DELETE FROM direct_uploads WHERE tenant_id=$1", [tenant]);
    for (const table of ["job_outbox", "asset_events"])
      await pool.query(
        `DELETE FROM ${table} WHERE asset_id IN(SELECT id FROM assets WHERE tenant_id=$1)`,
        [tenant],
      );
    await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
  }
});
