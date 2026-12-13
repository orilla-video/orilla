import { test, expect } from "@playwright/test";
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

test("shared player supports keyboard and renews playing media without losing state or applying stale renewal failures", async ({
  page,
  request,
}) => {
  test.setTimeout(180000);
  const tenant = randomUUID(),
    token = randomUUID(),
    secret = randomBytes(24).toString("hex");
  const dir = await mkdtemp(join(tmpdir(), "videojs-player-"));
  const sdk = new Mux({
    tokenId: token,
    tokenSecret: secret,
    baseURL: config.publicUrl,
    maxRetries: 0,
  });
  let assetId: string | undefined, keyId: string | undefined;
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Player integration",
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
      "testsrc2=size=1280x720:rate=30",
      "-t",
      "24",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "2",
      file,
    ]);
    const upload = await sdk.video.uploads.create({
      cors_origin: "*",
      new_asset_settings: { playback_policies: ["public", "signed"] },
    });
    expect(
      (
        await request.put(upload.url!, {
          data: await readFile(file),
          headers: { "content-type": "video/mp4" },
        })
      ).status(),
    ).toBe(200);
    assetId = (await sdk.video.uploads.retrieve(upload.id)).asset_id!;
    await expect
      .poll(async () => (await sdk.video.assets.retrieve(assetId!)).status, {
        timeout: 90000,
      })
      .toBe("ready");
    const asset = await sdk.video.assets.retrieve(assetId);
    const pub = asset.playback_ids!.find((p) => p.policy === "public")!.id,
      signed = asset.playback_ids!.find((p) => p.policy === "signed")!.id;
    const pair = await sdk.system.signingKeys.create();
    keyId = pair.id;
    const jwt = await sdk.jwt.signPlaybackId(signed, {
      keyId: pair.id,
      keySecret: pair.private_key!,
      expiration: "5m",
    });
    const original = {
      playbackId: pub,
      url: `${config.publicUrl}/stream/${pub}.m3u8`,
    };
    await page.goto(
      `${config.webOrigin}/@fs${process.cwd()}/tests/e2e/fixtures/player-react.html`,
    );
    await page.waitForFunction(() => Boolean(window.playerHarness));
    await page.evaluate((d) => window.playerHarness.setDescriptor(d), original);
    const video = page.locator("video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(2);
    await video.evaluate((v: HTMLVideoElement) => {
      v.muted = true;
    });
    await video.focus();
    await page.keyboard.press("k");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(0.2);
    await page.keyboard.press("k");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.paused))
      .toBe(true);
    await video.hover();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("menuitem", { name: /Quality/ }).click();
    await page
      .getByRole("menuitemradio", { name: "720p", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await video.evaluate((v: HTMLVideoElement) => {
      v.currentTime = 5;
      v.playbackRate = 1.5;
      v.volume = 0.35;
      return v.play();
    });
    // Same media URL; updating expiry must not reset the source or lose play intent.
    await page.evaluate(
      (d) =>
        window.playerHarness.setDescriptor({
          ...d,
          expiresAt: new Date(Date.now() + 16000).toISOString(),
        }),
      original,
    );
    await expect
      .poll(() => page.evaluate(() => window.playerHarness.renewRequested), {
        timeout: 5000,
      })
      .toBe(true);
    const before = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
    await page.evaluate(
      (d) => {
        window.playerHarness.setDescriptor(d);
        window.playerHarness.resolveRenew(true);
      },
      {
        ...original,
        url: `${config.publicUrl}/stream/${signed}.m3u8?token=${jwt}`,
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      },
    );
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(before + 0.2);
    expect(
      await video.evaluate((v: HTMLVideoElement) => ({
        paused: v.paused,
        rate: v.playbackRate,
        volume: v.volume,
      })),
    ).toEqual({ paused: false, rate: 1.5, volume: 0.35 });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoHeight), {
        timeout: 15000,
      })
      .toBe(720);
    // Two URL replacements while the first manifest is delayed must keep the original state.
    let release = () => {};
    let intercepted = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(original.url, async (route) => {
      intercepted = true;
      await gate;
      await route.continue().catch(() => {});
    });
    const rapidBefore = await video.evaluate(
      (v: HTMLVideoElement) => v.currentTime,
    );
    await page.evaluate((d) => window.playerHarness.setDescriptor(d), original);
    await expect.poll(() => intercepted).toBe(true);
    await page.evaluate((d) => window.playerHarness.setDescriptor(d), {
      ...original,
      url: `${config.publicUrl}/stream/${signed}.m3u8?token=${jwt}`,
    });
    release();
    await page.unroute(original.url);
    await expect.soft
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(rapidBefore);
    expect
      .soft(await video.evaluate((v: HTMLVideoElement) => v.paused))
      .toBe(false);
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    // A different asset gets its own media lifecycle and starts paused at zero.
    await page.evaluate(
      (d) =>
        window.playerHarness.setDescriptor({
          ...d,
          playbackId: "different-asset",
        }),
      original,
    );
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(2);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBe(0);
    expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
    await page.evaluate((d) => {
      window.playerHarness.renewRequested = false;
      window.playerHarness.setDescriptor({
        ...d,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      });
    }, original);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(2);
    await video.evaluate((v: HTMLVideoElement) => {
      v.muted = true;
      return v.play();
    });
    await expect
      .poll(() => page.evaluate(() => window.playerHarness.renewRequested))
      .toBe(true);
    await page.evaluate(
      (d) =>
        window.playerHarness.setDescriptor({ ...d, playbackId: "replacement" }),
      original,
    );
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(2);
    await page.evaluate(() => window.playerHarness.resolveRenew(false));
    await expect(
      page.getByText(
        "The playback link has expired. Request a new link to continue.",
        { exact: true },
      ),
    ).toHaveCount(0);
    // A media error must not invalidate the pending renewal's terminal result.
    await page.evaluate((d) => {
      window.playerHarness.renewRequested = false;
      window.playerHarness.setDescriptor({
        ...d,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      });
    }, original);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(2);
    await video.evaluate((v: HTMLVideoElement) => {
      v.muted = true;
      return v.play();
    });
    await expect
      .poll(() => page.evaluate(() => window.playerHarness.renewRequested))
      .toBe(true);
    await video.evaluate((v: HTMLVideoElement) => {
      v.src = "/missing-player-media.mp4";
      v.load();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => Boolean(v.error)))
      .toBe(true);
    await expect
      .poll(() => page.evaluate(() => window.playerHarness.playbackErrors))
      .toBeGreaterThan(0);
    await page.evaluate(() => window.playerHarness.resolveRenew(false));
    await expect(
      page.getByRole("status").filter({ hasText: "Request a new link" }),
    ).toBeVisible();
    expect(await page.evaluate(() => window.playerHarness.submissions)).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    if (keyId) await sdk.system.signingKeys.delete(keyId).catch(() => {});
    if (assetId) {
      await sdk.video.assets.delete(assetId).catch(() => {});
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
      for (const table of ["job_outbox", "asset_events"])
        await pool.query(`DELETE FROM ${table} WHERE asset_id=$1`, [assetId]);
      await pool.query("DELETE FROM assets WHERE id=$1", [assetId]);
    }
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
  }
});
