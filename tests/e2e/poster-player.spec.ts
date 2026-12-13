import {
  settings,
  submenu,
  choose,
  selected,
  closeSettings,
  openChapters,
} from "./fixtures/player-controls.js";
import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Mux from "@mux/ts";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";
import { config } from "../../packages/core/infrastructure/config.js";

test("operator selects and resets a poster; player supports preview, keyboard, audio, speed and viewer isolation", async ({
  page,
  request,
  browser,
}) => {
  page.setDefaultTimeout(20000);
  const org = randomUUID(),
    env = randomUUID(),
    admin = randomUUID(),
    viewer = randomUUID(),
    token = randomUUID(),
    secret = randomBytes(32).toString("hex");
  const email = `poster-${randomUUID()}@example.test`,
    readerEmail = `poster-reader-${randomUUID()}@example.test`,
    password = "Poster fixture password 123!";
  const dir = await mkdtemp(join(tmpdir(), "poster-panel-"));
  let assetId: string | undefined;
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
    org,
    "Tests de miniaturas",
  ]);
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    env,
    "Tests de miniaturas",
  ]);
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
    [env, org, "Desarrollo"],
  );
  for (const [id, address, role] of [
    [admin, email, "admin"],
    [viewer, readerEmail, "viewer"],
  ]) {
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
      [
        id,
        address,
        role === "admin" ? "Operador de pruebas" : "Lector de pruebas",
        await hashPassword(password),
      ],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
      [org, id, role],
    );
  }
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [token, hashSecret(secret), env, ["video:read", "video:write"]],
  );
  const sdk = new Mux({
    tokenId: token,
    tokenSecret: secret,
    baseURL: config.publicUrl,
    maxRetries: 0,
  });
  const capture = async (name: string) => {
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    for (const [suffix, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      if (name === "timeline") {
        const seek = page.locator(".media-time-slider");
        await seek.hover({ position: { x: 120, y: 5 } });
        await expect(page.locator(".media-slider-thumbnail-image")).toBeVisible(
          {
            timeout: 60000,
          },
        );
      }
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({
        path: `apps/web/.impeccable/review/poster-${name}-${suffix}.png`,
        fullPage: true,
        animations: "disabled",
      });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  try {
    const path = join(dir, "video.mp4");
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
      "10",
      "-c:v",
      "libx264",
      "-threads",
      "2",
      "-c:a",
      "aac",
      path,
    ]);
    const upload = await sdk.video.uploads.create({
      cors_origin: "*",
      new_asset_settings: { meta: { title: "Video de prueba de miniaturas" } },
    });
    expect(
      (
        await request.put(upload.url!, {
          data: await readFile(path),
          headers: { "content-type": "application/octet-stream" },
        })
      ).status(),
    ).toBe(200);
    assetId = (await sdk.video.uploads.retrieve(upload.id)).asset_id!;
    await expect
      .poll(async () => (await sdk.video.assets.retrieve(assetId!)).status, {
        timeout: 90000,
      })
      .toBe("ready");
    await pool.query("UPDATE assets SET mux_managed=false WHERE id=$1", [
      assetId,
    ]);
    await page.goto("/");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page
      .getByRole("button", { name: /Video de prueba de miniaturas/ })
      .click();
    const video = page.locator("video");
    await expect(page.getByAltText("Video thumbnail")).toBeVisible({
      timeout: 60000,
    });
    await expect(
      page.getByRole("button", { name: "Play", exact: true }),
    ).toBeEnabled();
    await page.getByRole("button", { name: "Mute", exact: true }).click();
    expect(await video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(0.2);
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await choose(page, "Speed", /1.5/);
    expect(await video.evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(
      1.5,
    );
    await video.focus();
    for (let i = 0; i < 20; i++) await video.press("ArrowDown");
    await video.press("ArrowUp");
    expect(await video.evaluate((v: HTMLVideoElement) => v.volume)).toBeCloseTo(
      0.05,
    );
    await closeSettings(page);
    await page
      .getByRole("button", { name: "Enter fullscreen", exact: true })
      .click();
    await expect
      .poll(() => page.evaluate(() => Boolean(document.fullscreenElement)))
      .toBe(true);
    await page
      .getByRole("button", { name: "Exit fullscreen", exact: true })
      .click();
    const seek = page.getByRole("slider", { name: "Seek", exact: true });
    await seek.focus();
    await seek.press("Home");
    await seek.press("ArrowRight");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeCloseTo(1, 1);
    await seek.hover();
    await expect
      .poll(
        () =>
          page
            .locator(".media-slider-thumbnail-image")
            .evaluateAll((images) =>
              images.some((img) => (img as HTMLImageElement).naturalWidth > 0),
            ),
        { timeout: 60000 },
      )
      .toBe(true);
    await capture("timeline");
    await page
      .getByRole("button", { name: "Choose current frame", exact: true })
      .click();
    await expect(page.getByLabel("Time in video (seconds)")).toBeFocused();
    const cors = await request.get(config.publicUrl + "/health/live", {
      headers: { Origin: config.webOrigin },
    });
    const exposed = cors.headers()["access-control-expose-headers"];
    expect(exposed).toContain("Retry-After");
    let preparing = false;
    await page.route("**/images/thumbnail.jpg?**", async (route) => {
      if (
        !preparing &&
        new URL(route.request().url()).searchParams.get("time") === "1.5"
      ) {
        preparing = true;
        await route.fulfill({
          status: 503,
          headers: {
            "Retry-After": "2",
            "Access-Control-Allow-Origin": config.webOrigin,
            "Access-Control-Expose-Headers": exposed,
          },
          body: "Preparing",
        });
      } else await route.continue();
    });
    await page.getByLabel("Time in video (seconds)").fill("1.5");
    await page.getByRole("button", { name: "View frame", exact: true }).click();
    await expect(
      page.getByAltText("Preview of the proposed thumbnail"),
    ).toBeVisible({ timeout: 60000 });
    expect(preparing).toBe(true);
    await capture("editor");
    await page
      .getByRole("button", { name: "Save thumbnail", exact: true })
      .click();
    await expect(
      page.getByText("Thumbnail saved.", { exact: true }),
    ).toBeVisible();
    expect(
      (
        await pool.query("SELECT compat_settings FROM assets WHERE id=$1", [
          assetId,
        ])
      ).rows[0].compat_settings.thumbnail_time,
    ).toBe(1.5);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeCloseTo(1, 1);
    expect(await video.evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(
      1.5,
    );
    await page.reload();
    await expect(page.locator("h1#detail-title")).toHaveText(
      "Video de prueba de miniaturas",
    );
    await expect(
      page.getByText("Frame selected at 0:01.", { exact: true }),
    ).toBeVisible();
    let failed = false;
    await page.route(
      `**/v1/assets/${assetId}/thumbnail-time`,
      async (route) => {
        if (!failed) {
          failed = true;
          await route.fulfill({
            status: 503,
            json: {
              message: "Could not restore la miniatura. Try again otra vez.",
            },
          });
        } else await route.continue();
      },
    );
    await page
      .getByRole("button", { name: "Use automatic selection", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText("Could not restore");
    await page
      .getByRole("button", { name: "Use automatic selection", exact: true })
      .click();
    await expect(
      page.getByText("Automatic thumbnail restored.", { exact: true }),
    ).toBeVisible();
    expect(
      (
        await pool.query("SELECT compat_settings FROM assets WHERE id=$1", [
          assetId,
        ])
      ).rows[0].compat_settings,
    ).not.toHaveProperty("thumbnail_time");
    const context = await browser.newContext();
    try {
      const reader = await context.newPage();
      await reader.goto(config.webOrigin);
      await reader
        .getByLabel("Email address", { exact: true })
        .fill(readerEmail);
      await reader.getByLabel("Password", { exact: true }).fill(password);
      await reader
        .getByRole("button", { name: "Sign in", exact: true })
        .click();
      await reader
        .getByRole("button", { name: /Video de prueba de miniaturas/ })
        .click();
      await expect(reader.getByAltText("Video thumbnail")).toBeVisible({
        timeout: 60000,
      });
      await expect(
        reader.getByRole("button", {
          name: "Choose current frame",
          exact: true,
        }),
      ).toHaveCount(0);
      await expect(
        reader.getByRole("slider", { name: "Seek", exact: true }),
      ).toBeVisible();
    } finally {
      await context.close();
    }
    await page
      .getByRole("button", { name: "Delete video", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Delete video", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await pool.query("SELECT status FROM assets WHERE id=$1", [assetId]))
            .rows[0]?.status,
        { timeout: 30000 },
      )
      .toBe("deleted");
  } finally {
    if (assetId) {
      await deletePrefix(`assets/${assetId}/`);
      for (const table of ["job_outbox", "asset_events"])
        await pool.query(`DELETE FROM ${table} WHERE asset_id=$1`, [assetId]);
      await pool.query("DELETE FROM assets WHERE id=$1", [assetId]);
    }
    await pool.query("DELETE FROM tenants WHERE id=$1", [env]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=ANY($1::uuid[])", [
      [admin, viewer],
    ]);
    await rm(dir, { recursive: true, force: true });
  }
});
