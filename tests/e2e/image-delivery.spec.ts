import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Mux from "@mux/ts";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import {
  uploadFile,
  deletePrefix,
} from "../../packages/core/infrastructure/storage.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
test("real queue renders browser-decodable images, animations and storyboard metadata", async ({
  page,
  request,
}) => {
  const tenant = randomUUID(),
    asset = randomUUID(),
    playback = randomBytes(24).toString("base64url"),
    id = randomUUID(),
    secret = randomUUID();
  const dir = await mkdtemp(join(tmpdir(), "image-browser-"));
  const sdk = new Mux({
    tokenId: id,
    tokenSecret: secret,
    baseURL: config.publicUrl,
    maxRetries: 0,
  });
  try {
    const source = join(dir, "source.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      source,
    ]);
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Image browser test",
    ]);
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, hashSecret(secret), tenant, ["video:read", "video:write"]],
    );
    await pool.query(
      "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,mux_managed,duration) VALUES($1,$2,$3,'Image browser','source.mp4','ready',$4,1,true,2)",
      [asset, tenant, randomUUID(), `assets/${asset}/source`],
    );
    await uploadFile(`assets/${asset}/source`, source);
    await pool.query(
      "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,'public')",
      [playback, asset],
    );
    await page.goto("/");
    for (const [file, w, h] of [
      ["thumbnail.jpg?width=100", 100, 56],
      ["thumbnail.png?width=101&height=101&fit_mode=pad", 101, 101],
      ["thumbnail.webp?time=1.999&rotate=90", 180, 320],
      ["animated.gif?end=1&width=160", 160, 90],
      ["animated.webp?end=1&width=160", 160, 90],
    ] as const) {
      const dimensions = await page.evaluate(async (url) => {
        const image = new Image();
        image.src = url;
        await image.decode();
        return [image.naturalWidth, image.naturalHeight];
      }, `${config.publicUrl}/image/${playback}/${file}`);
      expect(dimensions).toEqual([w, h]);
    }
    const response = await request.get(
      `${config.publicUrl}/image/${playback}/storyboard.json?format=webp`,
    );
    expect(response.status()).toBe(200);
    const metadata = await response.json();
    expect(metadata.tiles).toHaveLength(50);
    expect(
      await page.evaluate(async (url) => {
        const image = new Image();
        image.src = url;
        await image.decode();
        return [image.naturalWidth, image.naturalHeight];
      }, metadata.url),
    ).toEqual([metadata.tile_width * 10, metadata.tile_height * 5]);
    const vtt = await request.get(
      `${config.publicUrl}/image/${playback}/storyboard.vtt?format=webp`,
    );
    expect(await vtt.text()).toContain("00:00:02.000");
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM image_cache WHERE asset_id=$1 AND status='ready'",
          [asset],
        )
      ).rows[0].count,
    ).toBe(6);
    await sdk.video.assets.delete(asset);
    await expect
      .poll(
        async () =>
          (await pool.query("SELECT status FROM assets WHERE id=$1", [asset]))
            .rows[0]?.status,
        { timeout: 20000 },
      )
      .toBe("deleted");
  } finally {
    await deletePrefix(`assets/${asset}/`);
    await pool.query("DELETE FROM job_outbox WHERE asset_id=$1", [asset]);
    await pool.query("DELETE FROM asset_events WHERE asset_id=$1", [asset]);
    await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
  }
});
