import {
  closeUpload,
  openLibraryAsset,
  selectDetailTab,
} from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";

test("audio selection hides video resolution controls while upload creation is pending", async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await page.route("**/v1/**", async (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: [] }),
      });
    await gate;
    await route.abort().catch(() => {});
  });
  try {
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in with an API key" }).click();
    await page
      .getByLabel("API key", { exact: true })
      .fill("selection-only-test-key");
    await page.getByRole("button", { name: "Open library" }).click();
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    await expect(page.getByLabel("Maximum resolution")).toBeVisible();
    await page.locator(".file-picker input").setInputFiles({
      name: "source.mp3",
      mimeType: "audio/mpeg",
      buffer: Buffer.from("selection-only fixture"),
    });
    await expect(page.getByLabel("Maximum resolution")).toHaveCount(0);
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [name, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page
        .locator('section[aria-labelledby="upload-heading"]')
        .screenshot({
          path: `apps/web/.impeccable/review/audio-only-upload-${name}.png`,
        });
    }
  } finally {
    release();
    await page.close();
  }
});

test("real audio upload plays and seeks in panel and iframe, offers M4A and no video imagery", async ({
  page,
  request,
  browser,
}) => {
  test.setTimeout(180000);
  const tenant = randomUUID(),
    key = randomBytes(24).toString("hex"),
    headers = { authorization: "Bearer " + key },
    dir = await mkdtemp(join(tmpdir(), "audio-only-browser-"));
  let id: string | undefined;
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Audio-only browser",
    ]);
    await pool.query("INSERT INTO api_keys(tenant_id,key_hash) VALUES($1,$2)", [
      tenant,
      createHash("sha256").update(key).digest("hex"),
    ]);
    const file = join(dir, "podcast.mp3");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=660:sample_rate=48000",
      "-t",
      "16",
      file,
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in with an API key" }).click();
    await page.getByLabel("API key", { exact: true }).fill(key);
    await page.getByRole("button", { name: "Open library" }).click();
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    await page.getByLabel("Video title").fill("Audio de prueba");
    await expect(page.locator(".file-picker input")).toHaveAttribute(
      "accept",
      /audio\/\*/,
    );
    await page.locator(".file-picker input").setInputFiles(file);
    await expect
      .poll(
        async () => {
          const a = (
            await pool.query(
              "SELECT id,status FROM assets WHERE tenant_id=$1",
              [tenant],
            )
          ).rows[0];
          id = a?.id;
          return a?.status;
        },
        { timeout: 60000 },
      )
      .toBe("ready");
    await closeUpload(page);
    await openLibraryAsset(page, /Audio de prueba/);
    await expect(page.locator(".detail-facts .status")).toHaveText("Ready");
    await expect(page.locator(".detail-facts")).toContainText("Audio only");
    await expect(page.getByRole("region", { name: "Trim audio" })).toBeVisible({
      timeout: 5000,
    });
    await expect(page.locator(".poster-section")).toHaveCount(0);
    await expect(page.getByText("Retry images", { exact: true })).toHaveCount(
      0,
    );
    const video = page.locator(".detail video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThan(1);
    expect(await video.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(0);
    await video.evaluate((v: HTMLVideoElement) => {
      v.muted = true;
      return v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(0.25);
    await video.evaluate((v: HTMLVideoElement) => {
      v.pause();
      v.currentTime = 7;
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.seeking))
      .toBe(false);
    expect(
      await video.evaluate((v: HTMLVideoElement) => v.currentTime),
    ).toBeCloseTo(7, 0);
    await selectDetailTab(page, "Downloads");
    const downloads = page.getByRole("region", {
      name: "Downloads",
      exact: true,
    });
    await expect(downloads.getByLabel("Download format")).toHaveValue(
      "audio-only",
    );
    expect(await downloads.locator("option").count()).toBe(1);
    await downloads
      .getByRole("button", { name: "Generate file", exact: true })
      .click();
    await expect(downloads.getByText("Ready", { exact: true })).toBeVisible({
      timeout: 30000,
    });
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [name, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await downloads.scrollIntoViewIfNeeded();
      await downloads.screenshot({
        path: `apps/web/.impeccable/review/audio-only-${name}.png`,
      });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({
        path: `apps/web/.impeccable/review/audio-only-${name}-context.png`,
        fullPage: true,
      });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
    const share = await request.post(
      `${config.publicUrl}/v1/assets/${id}/sharing`,
      { headers, data: {} },
    );
    expect(share.status()).toBe(201);
    const body = await share.json();
    const descriptor = await request.get(
      `${config.publicUrl}/playback/${body.id}`,
    );
    expect(descriptor.status()).toBe(200);
    expect((await descriptor.json()).posterUrl).toBeUndefined();
    const player = await browser.newPage();
    try {
      await player.goto(`${config.publicUrl}/embed/${body.id}`);
      const audio = player.locator("video");
      await expect
        .poll(() => audio.evaluate((v: HTMLVideoElement) => v.readyState))
        .toBeGreaterThan(1);
      await audio.evaluate((v: HTMLVideoElement) => {
        v.muted = true;
        return v.play();
      });
      await expect
        .poll(() => audio.evaluate((v: HTMLVideoElement) => v.currentTime))
        .toBeGreaterThan(0.25);
      expect(await audio.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(
        0,
      );
      await expect(
        player.getByText("Retry images", { exact: true }),
      ).toHaveCount(0);
    } finally {
      await player.close();
    }
    expect(
      (await pool.query("SELECT id FROM image_cache WHERE asset_id=$1", [id]))
        .rowCount,
    ).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    for (const row of (
      await pool.query("SELECT id FROM assets WHERE tenant_id=$1", [tenant])
    ).rows) {
      await request.delete(`${config.publicUrl}/v1/assets/${row.id}`, {
        headers,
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
    for (const table of ["job_outbox", "asset_events"])
      await pool.query(
        `DELETE FROM ${table} WHERE asset_id IN(SELECT id FROM assets WHERE tenant_id=$1)`,
        [tenant],
      );
    await pool.query("DELETE FROM uploads WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
  }
});
