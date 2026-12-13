import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Orilla,
  uploadFile,
  signPlaybackToken,
} from "../../packages/sdk/dist/index.js";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import {
  deletePrefix,
  downloadObject,
} from "../../packages/core/infrastructure/storage.js";
test("owned SDK legacy MP4 plays signed native video, disables independently and switches to modern download", async ({
  page,
  request,
}) => {
  const tenant = randomUUID(),
    token = randomUUID(),
    secret = randomBytes(24).toString("hex"),
    sdk = new Orilla({
      baseURL: config.publicUrl,
      tokenId: token,
      tokenSecret: secret,
    }),
    dir = await mkdtemp(join(tmpdir(), "legacy-sdk-browser-"));
  try {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Legacy MP4 browser",
    ]);
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [
        token,
        hashSecret(secret),
        tenant,
        ["video:read", "video:write", "system:read", "system:write"],
      ],
    );
    const file = join(dir, "source.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "1",
      "-c:a",
      "aac",
      file,
    ]);
    const original = await readFile(file);
    const upload = await sdk.uploads.create({
      cors_origin: config.webOrigin,
      new_asset_settings: {
        mp4_support: "capped-1080p",
        normalize_audio: true,
      },
    });
    await uploadFile(upload.url!, original);
    const id = (await sdk.uploads.retrieve(upload.id)).asset_id!;
    await expect
      .poll(
        async () => (await sdk.assets.retrieve(id)).static_renditions?.status,
        { timeout: 90000 },
      )
      .toBe("ready");
    const asset = await sdk.assets.retrieve(id);
    expect(asset.normalize_audio).toBe(true);
    expect(asset.static_renditions?.files?.map((f) => f.name)).toEqual([
      "capped-1080p.mp4",
    ]);
    const source = (
        await pool.query("SELECT source_key FROM assets WHERE id=$1", [id])
      ).rows[0].source_key,
      retained = join(dir, "retained.mp4");
    await downloadObject(source, retained);
    expect(await readFile(retained)).toEqual(original);
    const playback = await sdk.assets.createPlaybackId(id, "signed"),
      key = await sdk.signingKeys.create(),
      jwt = await signPlaybackToken(playback.id, key, { expiresIn: 300 }),
      url = sdk.media.downloadURL(playback.id, "capped-1080p.mp4", jwt);
    expect(
      (
        await request.get(
          sdk.media.downloadURL(playback.id, "capped-1080p.mp4"),
        )
      ).status(),
    ).toBe(401);
    expect((await request.head(url)).status()).toBe(200);
    expect(
      (await request.get(url, { headers: { Range: "bytes=0-31" } })).status(),
    ).toBe(206);
    await page.setContent("<video controls muted></video>");
    const video = page.locator("video");
    await video.evaluate((v: HTMLVideoElement, url: string) => {
      v.src = url;
      v.muted = true;
      return v.play();
    }, url);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(0.1);
    expect(await video.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(
      640,
    );
    await sdk.assets.setMP4Support(id, "none");
    expect((await request.get(url)).status()).toBe(404);
    expect(
      (await request.get(sdk.media.hlsURL(playback.id, jwt))).status(),
    ).toBe(200);
    const modern = await sdk.assets.createRendition(id, {
      resolution: "highest",
    });
    await expect
      .poll(
        async () => {
          const r = await sdk.assets.retrieve(id);
          return r.static_renditions?.files?.find(
            (f) => "id" in f && f.id === modern.id,
          );
        },
        { timeout: 60000 },
      )
      .toMatchObject({ status: "ready" });
    expect(
      (
        await request.head(
          sdk.media.downloadURL(playback.id, "highest.mp4", jwt),
        )
      ).status(),
    ).toBe(200);
    const events = (
      await pool.query(
        "SELECT type FROM webhook_events WHERE tenant_id=$1 AND type LIKE 'video.asset.static_renditions.%'",
        [tenant],
      )
    ).rows.map((r) => r.type);
    for (const type of ["preparing", "ready", "deleted"])
      expect(
        events.filter((t) => t === `video.asset.static_renditions.${type}`),
      ).toHaveLength(1);
  } finally {
    await page.close();
    for (const row of (
      await pool.query("SELECT id FROM assets WHERE tenant_id=$1", [tenant])
    ).rows) {
      await sdk.assets.delete(row.id);
      await expect
        .poll(
          async () =>
            (
              await pool.query("SELECT status FROM assets WHERE id=$1", [
                row.id,
              ])
            ).rows[0]?.status,
          { timeout: 60000 },
        )
        .toBe("deleted");
      await deletePrefix(`assets/${row.id}/`);
    }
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
