import {
  closeUpload,
  openLibraryAsset,
  returnToLibrary,
  selectDetailTab,
} from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";
test("panel configures resolution, copies real private/public iframe code and revokes public access", async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(180000);
  page.setDefaultTimeout(15000);
  const tenant = randomUUID(),
    key = randomBytes(24).toString("hex"),
    dir = await mkdtemp(join(tmpdir(), "sharing-browser-"));
  const headers = { authorization: "Bearer " + key };
  let assetId: string | undefined;
  const host = createServer();
  const viewer = await browser.newPage();
  try {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Sharing browser test",
    ]);
    await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
      createHash("sha256").update(key).digest("hex"),
      tenant,
    ]);
    const file = join(dir, "video.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=60",
      "-t",
      "3",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "2",
      file,
    ]);
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: config.webOrigin,
      });
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in with an API key" }).click();
    await page.getByLabel("API key", { exact: true }).fill(key);
    await page.getByRole("button", { name: "Open library" }).click();
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    await page
      .getByLabel("Video title", { exact: true })
      .fill("Video para insertar");
    await page.getByLabel("Maximum resolution").selectOption("2160p");
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [name, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.screenshot({
        path: `apps/web/.impeccable/review/resolution-${name}.png`,
        fullPage: true,
        animations: "disabled",
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator("input[type=file]").first().setInputFiles(file);
    await expect
      .poll(
        async () => {
          const response = await request.get(config.publicUrl + "/v1/assets", {
            headers,
          });
          const a = (await response.json()).data[0];
          assetId = a?.id;
          return a?.status;
        },
        { timeout: 60000 },
      )
      .toBe("ready");
    const asset = await (
      await request.get(`${config.publicUrl}/v1/assets/${assetId}`, { headers })
    ).json();
    expect(asset.max_resolution_tier).toBe("2160p");
    expect(asset.variants[0].frameRate).toBe(60);
    await closeUpload(page);
    await openLibraryAsset(page, /Video para insertar/);
    await selectDetailTab(page, "Share and embed");
    await page.getByRole("button", { name: "Configure iframe" }).click();
    await expect(page.getByLabel("Iframe code")).toHaveValue(/<iframe/);
    await page.getByRole("checkbox", { name: "Autoplay", exact: true }).check();
    await expect(
      page.getByRole("checkbox", { name: "Start muted", exact: true }),
    ).toBeChecked();
    await page.getByLabel("Loop video", { exact: true }).check();
    await page.getByLabel("Start at second").fill("0.5");
    await page
      .getByRole("button", { name: "Copy iframe", exact: true })
      .click();
    const code = await page.evaluate(() => navigator.clipboard.readText());
    expect(code).toContain("<iframe");
    expect(code).toContain("native-token=");
    expect(code).not.toContain(key);
    host.on("request", (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<!doctype html>${code}`);
    });
    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    await viewer.goto(
      `http://127.0.0.1:${(host.address() as { port: number }).port}`,
    );
    const video = viewer.frameLocator("iframe").locator("video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), {
        timeout: 20000,
      })
      .toBeGreaterThanOrEqual(2);
    expect(
      await video.evaluate((v: HTMLVideoElement) => v.muted && v.loop),
    ).toBe(true);
    await page
      .getByRole("button", { name: "Create public link", exact: true })
      .click();
    await expect(page.getByLabel("Link access")).not.toHaveValue("temporary");
    const publicUrl = await page.getByLabel("Player link").inputValue();
    expect(publicUrl).not.toContain("token=");
    await page.getByRole("button", { name: "Copy link", exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      publicUrl,
    );
    await viewer.goto(publicUrl);
    await expect
      .poll(
        () =>
          viewer
            .locator("video")
            .evaluate((v: HTMLVideoElement) => v.readyState),
        { timeout: 20000 },
      )
      .toBeGreaterThanOrEqual(2);
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    await selectDetailTab(page, "General");
    await expect
      .poll(
        () =>
          page
            .getByRole("img", { name: "Video thumbnail", exact: true })
            .evaluate(
              (img: HTMLImageElement) => img.complete && img.naturalWidth > 0,
            ),
        { timeout: 30000 },
      )
      .toBe(true);
    await selectDetailTab(page, "Share and embed");
    for (const [name, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => {
        await document.fonts.ready;
        for (
          let y = 0;
          y < document.documentElement.scrollHeight;
          y += innerHeight
        ) {
          scrollTo(0, y);
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
        }
        scrollTo(0, 0);
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
      });
      await page.screenshot({
        path: `apps/web/.impeccable/review/sharing-${name}.png`,
        fullPage: true,
        animations: "disabled",
      });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
    await page.getByRole("button", { name: "Revoke public link" }).click();
    await expect(page.getByLabel("Link access")).toHaveValue("temporary");
    const id = new URL(publicUrl).pathname.split("/").at(-1);
    expect(
      (await request.get(`${config.publicUrl}/playback/${id}`)).status(),
    ).toBe(404);
    await page
      .getByRole("button", { name: "Create public link", exact: true })
      .click();
    await expect(page.getByLabel("Link access")).not.toHaveValue("temporary");
    const externalId = new URL(
      await page.getByLabel("Player link").inputValue(),
    ).pathname
      .split("/")
      .at(-1);
    await page.getByRole("button", { name: "Close embed options" }).click();
    expect(
      (
        await request.delete(
          `${config.publicUrl}/v1/assets/${assetId}/sharing/${externalId}`,
          { headers },
        )
      ).status(),
    ).toBe(204);
    await selectDetailTab(page, "Share and embed");
    await page.getByRole("button", { name: "Configure iframe" }).click();
    await expect(page.getByLabel("Link access")).toHaveValue("temporary");
    await expect(page.getByLabel("Iframe code")).toHaveValue(/native-token=/);
    await returnToLibrary(page);
    await page.getByRole("button", { name: "Import URL", exact: true }).click();
    const importer = page.getByRole("region", {
      name: "Import a video by URL",
    });
    await expect(importer.getByLabel("Maximum resolution")).toBeVisible();
    await importer.getByLabel("Maximum resolution").selectOption("1440p");
  } finally {
    await viewer.close();
    host.closeAllConnections();
    if (host.listening)
      await new Promise<void>((resolve) => host.close(() => resolve()));
    await page.close();
    if (assetId) {
      await request.delete(`${config.publicUrl}/v1/assets/${assetId}`, {
        headers,
      });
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
