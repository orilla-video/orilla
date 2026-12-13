import {
  closeUpload,
  openLibraryAsset,
  returnToLibrary,
} from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Mux from "@mux/ts";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import {
  deletePrefix,
  downloadObject,
} from "../../packages/core/infrastructure/storage.js";
test("real panel Uppy upload is managed and played by the SDK without implicit public sharing", async ({
  page,
  request,
  browser,
}) => {
  const tenants = [randomUUID(), randomUUID()],
    native = randomBytes(24).toString("hex"),
    tokens = tenants.map(() => ({
      id: randomUUID(),
      secret: randomBytes(24).toString("hex"),
    })),
    dir = await mkdtemp(join(tmpdir(), "native-sdk-browser-"));
  let id: string | undefined, keyId: string | undefined;
  const sdk = new Mux({
      baseURL: config.publicUrl,
      tokenId: tokens[0].id,
      tokenSecret: tokens[0].secret,
      maxRetries: 0,
    }),
    foreign = new Mux({
      baseURL: config.publicUrl,
      tokenId: tokens[1].id,
      tokenSecret: tokens[1].secret,
      maxRetries: 0,
    });
  try {
    for (const [i, tenant] of tenants.entries()) {
      await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
        tenant,
        "Native SDK browser",
      ]);
      await pool.query(
        "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
        [
          tokens[i].id,
          hashSecret(tokens[i].secret),
          tenant,
          ["video:read", "video:write", "system:read", "system:write"],
        ],
      );
    }
    await pool.query("INSERT INTO api_keys(tenant_id,key_hash) VALUES($1,$2)", [
      tenants[0],
      createHash("sha256").update(native).digest("hex"),
    ]);
    const file = join(dir, "panel.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc=0.005*sin(2*PI*440*t):s=44100:c=mono",
      "-t",
      "6",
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
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in with an API key" }).click();
    await page.getByLabel("API key", { exact: true }).fill(native);
    await page.getByRole("button", { name: "Open library" }).click();
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    await page.getByLabel("Video title").fill("Video del panel para SDK");
    await page.getByLabel("Maximum resolution").selectOption("1440p");
    await page.getByLabel("Normalize audio volume", { exact: true }).check();
    await page.locator(".file-picker input").setInputFiles(file);
    await expect
      .poll(
        async () => {
          const assets = (await sdk.video.assets.list()).data;
          id = assets.find(
            (a) => a.meta?.title === "Video del panel para SDK",
          )?.id;
          return id ? (await sdk.video.assets.retrieve(id)).status : undefined;
        },
        { timeout: 90000 },
      )
      .toBe("ready");
    const asset = await sdk.video.assets.retrieve(id!);
    expect(asset).toMatchObject({
      normalize_audio: true,
      max_resolution_tier: "1440p",
      playback_ids: [],
    });
    await expect(foreign.video.assets.retrieve(id!)).rejects.toMatchObject({
      status: 404,
    });
    expect(
      (await sdk.video.assets.retrieveInputInfo(id!))[0].file,
    ).toMatchObject({
      container_format: "mp4",
      tracks: [
        { type: "video", width: 640, height: 360 },
        { type: "audio", sample_rate: 44100 },
      ],
    });
    const source = (
        await pool.query("SELECT source_key FROM assets WHERE id=$1", [id])
      ).rows[0].source_key,
      retained = join(dir, "retained.mp4");
    await downloadObject(source, retained);
    expect(await readFile(retained)).toEqual(await readFile(file));
    await closeUpload(page);
    await openLibraryAsset(page, /Video del panel para SDK/);
    const video = page.locator(".detail video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThan(1);
    await video.evaluate((v: HTMLVideoElement) => {
      v.muted = true;
      return v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(0.25);
    await sdk.video.assets.update(id!, {
      meta: { title: "Editado desde SDK" },
    });
    await expect(page.locator("h1#detail-title")).toContainText(
      "Editado desde SDK",
      { timeout: 15000 },
    );
    const playback = await sdk.video.assets.createPlaybackId(id!, {
        policy: "signed",
      }),
      key = await sdk.system.signingKeys.create();
    keyId = key.id;
    const token = await sdk.jwt.signPlaybackId(playback.id!, {
        keyId: key.id!,
        keySecret: key.private_key!,
        expiration: "5m",
      }),
      url = `${config.publicUrl}/stream/${playback.id}.m3u8?token=${token}`;
    expect((await request.get(url.split("?")[0])).status()).toBe(401);
    expect((await request.get(url)).status()).toBe(200);
    const embed = await browser.newPage();
    try {
      await embed.goto(
        `${config.publicUrl}/embed/${playback.id}?playback-token=${token}`,
      );
      const player = embed.locator("video");
      await expect
        .poll(() => player.evaluate((v: HTMLVideoElement) => v.readyState), {
          timeout: 20000,
        })
        .toBeGreaterThan(1);
      await player.evaluate((v: HTMLVideoElement) => {
        v.muted = true;
        return v.play();
      });
      await expect
        .poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime))
        .toBeGreaterThan(0.25);
    } finally {
      await embed.close();
    }
    await sdk.video.assets.deletePlaybackId(id!, playback.id!);
    expect((await request.get(url)).status()).toBe(404);
    expect((await sdk.video.assets.retrieve(id!)).playback_ids).toEqual([]);
    await returnToLibrary(page);
    await sdk.video.assets.delete(id!);
    await expect(
      page
        .getByRole("region", { name: "Video list", exact: true })
        .getByRole("button", { name: /Editado desde SDK/ }),
    ).toHaveCount(0, { timeout: 15000 });
    const events = (
      await pool.query(
        "SELECT type FROM webhook_events WHERE tenant_id=$1 AND type IN ('video.asset.created','video.asset.ready')",
        [tenants[0]],
      )
    ).rows.map((r) => r.type);
    expect(events.filter((t) => t === "video.asset.created")).toHaveLength(1);
    expect(events.filter((t) => t === "video.asset.ready")).toHaveLength(1);
  } finally {
    await page.close();
    for (const row of (
      await pool.query("SELECT id FROM assets WHERE tenant_id=$1", [tenants[0]])
    ).rows) {
      await request.delete(`${config.publicUrl}/v1/assets/${row.id}`, {
        headers: { authorization: "Bearer " + native },
      });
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
    if (keyId) await sdk.system.signingKeys.delete(keyId).catch(() => {});
    for (const table of ["job_outbox", "asset_events"])
      await pool.query(
        `DELETE FROM ${table} WHERE asset_id IN(SELECT id FROM assets WHERE tenant_id=ANY($1::uuid[]))`,
        [tenants],
      );
    await pool.query("DELETE FROM uploads WHERE tenant_id=ANY($1::uuid[])", [
      tenants,
    ]);
    await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
      tenants,
    ]);
    await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
      tenants,
    ]);
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
    await rm(dir, { recursive: true, force: true });
  }
});
