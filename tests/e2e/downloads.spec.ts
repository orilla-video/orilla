import {
  closeUpload,
  openLibraryAsset,
  selectDetailTab,
} from "./fixtures/library-navigation.js";
import { test, expect, type Page } from "@playwright/test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
test("dashboard generates durable MP4/M4A, downloads real files, shares explicitly and keeps viewers read only", async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(180000);
  page.setDefaultTimeout(15000);
  const tenant = randomUUID(),
    org = randomUUID(),
    admin = randomUUID(),
    viewer = randomUUID(),
    key = randomBytes(24).toString("hex");
  const password = "Download browser password 123!",
    email = admin + "@example.test",
    viewerEmail = viewer + "@example.test";
  const dir = await mkdtemp(join(tmpdir(), "downloads-browser-")),
    headers = { authorization: "Bearer " + key };
  let assetId: string | undefined;
  const reader = await browser.newPage();
  const login = async (p: Page, address: string) => {
    await p.goto("/");
    await p.getByLabel("Email address", { exact: true }).fill(address);
    await p.getByLabel("Password", { exact: true }).fill(password);
    await p.getByRole("button", { name: "Sign in", exact: true }).click();
  };
  const capture = async (name: string) => {
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [suffix, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => {
        await document.fonts.ready;
        scrollTo(0, 0);
      });
      const downloads = page.getByRole("region", {
        name: "Downloads",
        exact: true,
      });
      await downloads.scrollIntoViewIfNeeded();
      await downloads.screenshot({
        path: `apps/web/.impeccable/review/downloads-${name}-${suffix}.png`,
        animations: "disabled",
      });
      await page.screenshot({
        path: `apps/web/.impeccable/review/downloads-${name}-${suffix}-context.png`,
        animations: "disabled",
      });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
  };
  try {
    await pool.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
      org,
      "Downloads de prueba",
    ]);
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Downloads de prueba",
    ]);
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
      [tenant, org, "Desarrollo"],
    );
    await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
      createHash("sha256").update(key).digest("hex"),
      tenant,
    ]);
    for (const [id, address, role] of [
      [admin, email, "admin"],
      [viewer, viewerEmail, "viewer"],
    ]) {
      await pool.query(
        "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
        [id, address, role, await hashPassword(password)],
      );
      await pool.query(
        "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
        [org, id, role],
      );
    }
    const source = join(dir, "video.mp4");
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
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "4",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "2",
      "-c:a",
      "aac",
      source,
    ]);
    await login(page, email);
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    await page
      .getByLabel("Video title", { exact: true })
      .fill("Video con archivos descargables");
    await page.locator("input[type=file]").first().setInputFiles(source);
    await expect
      .poll(
        async () => {
          const a = (
            await (
              await request.get(config.publicUrl + "/v1/assets", { headers })
            ).json()
          ).data[0];
          assetId = a?.id;
          return a?.status;
        },
        { timeout: 60000 },
      )
      .toBe("ready");
    await closeUpload(page);
    const dashboardUrl = page.url();
    const slowList = "**/v1/assets/*/renditions";
    await page.route(slowList, async (route) => {
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 5100));
      await route.fulfill({ response }).catch(() => {});
    });
    await openLibraryAsset(page, /Video con archivos descargables/);
    await selectDetailTab(page, "Downloads");
    const section = page.getByRole("region", {
      name: "Downloads",
      exact: true,
    });
    await expect(section).toBeVisible();
    await expect(
      section.getByText("There are no downloadable files yet."),
    ).toBeVisible({ timeout: 12000 });
    await page.unroute(slowList);
    await expect(
      section.getByRole("button", { name: "Generate file", exact: true }),
    ).toBeVisible();
    await capture("empty");
    let failed = false;
    await page.route("**/v1/assets/*/renditions", async (route) => {
      if (!failed && route.request().method() === "POST") {
        failed = true;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            message: "Could not confirm la generación. Try again de nuevo.",
          }),
        });
      } else await route.continue();
    });
    await section
      .getByRole("button", { name: "Generate file", exact: true })
      .click();
    await expect(section.getByRole("alert")).toContainText("Could not confirm");
    await capture("error");
    await section
      .getByRole("button", { name: "Generate file", exact: true })
      .click();
    const mp4 = section
      .getByRole("listitem")
      .filter({ hasText: "highest.mp4" });
    await expect(mp4).toBeVisible();
    if (await mp4.getByText("Preparing", { exact: true }).isVisible())
      await capture("preparing");
    await expect(
      mp4.getByRole("button", { name: "Download file", exact: true }),
    ).toBeVisible({ timeout: 60000 });
    await section.getByLabel("Download format").selectOption("audio-only");
    await section
      .getByRole("button", { name: "Generate file", exact: true })
      .click();
    const audio = section
      .getByRole("listitem")
      .filter({ hasText: "audio.m4a" });
    await expect(
      audio.getByRole("button", { name: "Download file", exact: true }),
    ).toBeVisible({ timeout: 60000 });
    for (const [row, ext, types] of [
      [mp4, "mp4", ["video", "audio"]],
      [audio, "m4a", ["audio"]],
    ] as const) {
      const waiting = page.waitForEvent("download");
      await row
        .getByRole("button", { name: "Download file", exact: true })
        .click();
      const downloaded = await waiting;
      expect(downloaded.suggestedFilename()).toMatch(
        new RegExp("\\." + ext + "$"),
      );
      const saved = join(dir, "download." + ext);
      await downloaded.saveAs(saved);
      expect(await downloaded.failure()).toBeNull();
      const info = JSON.parse(
        await runMediaProcess(config.ffprobe, [
          "-v",
          "error",
          "-show_streams",
          "-show_format",
          "-of",
          "json",
          saved,
        ]),
      );
      expect(
        info.streams.map((s: { codec_type: string }) => s.codec_type),
      ).toEqual(types);
      expect(Number(info.format.duration)).toBeGreaterThan(3.5);
    }
    // A delayed grant must not trigger a download after its detail view has closed.
    let releaseGrant!: () => void,
      grantReady!: () => void,
      grantFinished!: () => void;
    const held = new Promise<void>((resolve) => {
        releaseGrant = resolve;
      }),
      started = new Promise<void>((resolve) => {
        grantReady = resolve;
      }),
      finished = new Promise<void>((resolve) => {
        grantFinished = resolve;
      });
    const downloadRoute = "**/v1/assets/*/renditions/*/download";
    await page.route(downloadRoute, async (route) => {
      try {
        const response = await route.fetch();
        grantReady();
        await held;
        await route.fulfill({ response });
      } catch {
        /* Closing the view aborts the request. */
      } finally {
        grantFinished();
      }
    });
    let staleDownloads = 0;
    const onStaleDownload = () => {
      staleDownloads++;
    };
    page.on("download", onStaleDownload);
    await mp4
      .getByRole("button", { name: "Download file", exact: true })
      .click();
    await started;
    await page
      .getByRole("button", { name: "Close details", exact: true })
      .click();
    releaseGrant();
    await finished;
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    expect(staleDownloads).toBe(0);
    expect(page.url()).toBe(dashboardUrl);
    await expect(section).toHaveCount(0);
    page.off("download", onStaleDownload);
    await page.unroute(downloadRoute);
    await openLibraryAsset(page, /Video con archivos descargables/);
    await selectDetailTab(page, "Downloads");
    await expect(
      mp4.getByRole("button", { name: "Download file", exact: true }),
    ).toBeVisible();
    expect(
      (
        await pool.query("SELECT id FROM playback_ids WHERE asset_id=$1", [
          assetId,
        ])
      ).rowCount,
    ).toBe(0);
    await expect(
      section.getByRole("button", { name: "Copy public link" }),
    ).toHaveCount(0);
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: config.webOrigin,
      });
    await selectDetailTab(page, "Share and embed");
    await page
      .getByRole("button", { name: "Configure iframe", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Create public link", exact: true })
      .click();
    await selectDetailTab(page, "Downloads");
    await expect(
      mp4.getByRole("button", { name: "Copy public link" }),
    ).toBeVisible({ timeout: 15000 });
    await mp4.getByRole("button", { name: "Copy public link" }).click();
    await expect(section.getByRole("status")).toContainText(
      "Public link copied.",
    );
    const publicUrl = await page.evaluate(() => navigator.clipboard.readText());
    expect(new URL(publicUrl).pathname).toMatch(
      /^\/stream\/[^/]+\/highest\.mp4$/,
    );
    expect(publicUrl).not.toContain("token=");
    expect((await request.head(publicUrl)).status()).toBe(200);
    await capture("ready");
    await page.evaluate(() =>
      Object.defineProperty(navigator.clipboard, "writeText", {
        configurable: true,
        value: async () => {
          throw new DOMException("Clipboard blocked", "NotAllowedError");
        },
      }),
    );
    await mp4.getByRole("button", { name: "Copy public link" }).click();
    await expect(section.getByRole("alert")).toContainText(
      "Copy the link manually",
    );
    await expect(section.getByLabel("Public link to copy")).toHaveValue(
      publicUrl,
    );
    await capture("clipboard-error");
    await page.evaluate(() =>
      Reflect.deleteProperty(navigator.clipboard, "writeText"),
    );
    await login(reader, viewerEmail);
    await openLibraryAsset(reader, /Video con archivos descargables/);
    await selectDetailTab(reader, "Downloads");
    const readerSection = reader.getByRole("region", {
      name: "Downloads",
      exact: true,
    });
    await expect(
      readerSection.getByRole("button", { name: "Download file" }),
    ).toHaveCount(2);
    await expect(
      readerSection.getByRole("button", { name: "Generate file" }),
    ).toHaveCount(0);
    await expect(
      readerSection.getByRole("button", { name: "Delete file" }),
    ).toHaveCount(0);
    const readerDownload = reader.waitForEvent("download");
    await readerSection
      .getByRole("button", { name: "Download file" })
      .first()
      .click();
    expect(await (await readerDownload).failure()).toBeNull();
    await selectDetailTab(page, "Share and embed");
    await page.getByRole("button", { name: "Revoke public link" }).click();
    await expect(page.getByLabel("Link access")).toHaveValue("temporary");
    expect((await request.head(publicUrl)).status()).toBe(404);
    await selectDetailTab(page, "Downloads");
    await mp4.getByRole("button", { name: "Delete file", exact: true }).click();
    await mp4
      .getByRole("button", { name: "Confirm deletion", exact: true })
      .click();
    await expect(mp4).toHaveCount(0, { timeout: 30000 });
    await expect(
      audio.getByRole("button", { name: "Download file", exact: true }),
    ).toBeVisible();
  } finally {
    await reader.close();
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
    await pool.query("DELETE FROM environments WHERE id=$1", [tenant]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=ANY($1::uuid[])", [
      [admin, viewer],
    ]);
    await rm(dir, { recursive: true, force: true });
  }
});
