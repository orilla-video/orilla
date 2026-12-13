import {
  openLibraryAsset,
  selectDetailTab,
} from "./fixtures/library-navigation.js";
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

test("panel manages text tracks, retries safely, previews captions and seeks chapters with viewer isolation", async ({
  page,
  request,
  browser,
}) => {
  page.setDefaultTimeout(15000);
  const org = randomUUID(),
    env = randomUUID(),
    admin = randomUUID(),
    viewer = randomUUID(),
    token = randomUUID(),
    secret = randomBytes(32).toString("hex");
  const email = `tracks-${randomUUID()}@example.test`,
    readerEmail = `tracks-reader-${randomUUID()}@example.test`,
    password = "Track panel fixture 123!";
  const dir = await mkdtemp(join(tmpdir(), "track-panel-"));
  let assetId: string | undefined;
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
    org,
    "Tests de pistas",
  ]);
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    env,
    "Tests de pistas",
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
    const preview = page.locator("video");
    await expect
      .poll(() => preview.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(2);
    const start = await preview.evaluate(
      (v: HTMLVideoElement) => v.currentTime,
    );
    await preview.evaluate((v: HTMLVideoElement) => {
      v.muted = true;
      return v.play();
    });
    await expect
      .poll(() => preview.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(start + 0.1);
    await preview.evaluate((v: HTMLVideoElement) => v.pause());
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    for (const [suffix, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({
        path: `apps/web/.impeccable/review/tracks-${name}-${suffix}.png`,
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
      "testsrc2=size=320x180:rate=30",
      "-t",
      "29",
      "-c:v",
      "libx264",
      "-threads",
      "2",
      path,
    ]);
    const upload = await sdk.video.uploads.create({
      cors_origin: "*",
      new_asset_settings: { meta: { title: "Video de prueba de pistas" } },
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
    // Exercise the native panel service on a legacy asset as well as compatible SDK assets elsewhere.
    await pool.query("UPDATE assets SET mux_managed=false WHERE id=$1", [
      assetId,
    ]);
    await page.goto("/");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await openLibraryAsset(page, /Video de prueba de pistas/);
    await selectDetailTab(page, "Tracks and subtitles");
    await expect(
      page.getByText("This video has no subtitles or chapters yet."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Add track", exact: true }).click();
    await expect(page.getByLabel("Text file URL")).toBeFocused();
    await page.getByLabel("Text file URL").fill("http://127.0.0.1/private.vtt");
    await page.getByLabel("Track name").fill("English");
    await page.getByLabel("Language code").fill("en");
    await page
      .getByRole("button", { name: "Create track", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText("Public URL");
    await page
      .getByLabel("Text file URL")
      .fill("https://tears-of-steel-subtitles.s3.amazonaws.com/tears-en.vtt");
    await page.getByLabel("Includes sounds and speaker names (CC)").check();
    await capture("form");
    let dropped = false;
    const keys: string[] = [];
    await page.route(`**/v1/assets/${assetId}/tracks`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      keys.push(route.request().headers()["idempotency-key"]);
      if (!dropped) {
        dropped = true;
        expect((await route.fetch()).status()).toBe(201);
        await route.abort("failed");
      } else await route.continue();
    });
    await page
      .getByRole("button", { name: "Create track", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText("Could not confirm");
    let renewFailed = false;
    await page.route(`**/v1/assets/${assetId}/playback`, async (route) => {
      if (!renewFailed) {
        renewFailed = true;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ message: "Error temporal de view." }),
        });
      } else await route.continue();
    });
    await page
      .getByRole("button", { name: "Create track", exact: true })
      .click();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    await expect(
      page
        .getByRole("listitem", { name: "English", exact: true })
        .getByText("Ready", { exact: true }),
    ).toBeVisible({ timeout: 30000 });
    expect(
      (
        await pool.query("SELECT id FROM text_tracks WHERE asset_id=$1", [
          assetId,
        ])
      ).rowCount,
    ).toBe(1);
    const video = page.locator("video");
    await choose(page, "Captions", "English");
    await expect
      .poll(() =>
        video.evaluate((v: HTMLVideoElement) =>
          Array.from(v.textTracks).some(
            (t) =>
              (t.kind === "subtitles" || t.kind === "captions") &&
              (t.cues?.length ?? 0) > 1,
          ),
        ),
      )
      .toBe(true);
    await video.evaluate((v: HTMLVideoElement) => {
      v.currentTime = 23.5;
    });
    await expect
      .poll(() =>
        video.evaluate((v: HTMLVideoElement) =>
          Array.from(v.textTracks)
            .filter((t) => t.mode === "showing")
            .flatMap((t) =>
              Array.from(t.activeCues ?? []).map((c) => (c as VTTCue).text),
            )
            .join(" "),
        ),
      )
      .toContain("You're a jerk, Thom.");
    // TextTrack mode changes are what native CC controls use; keep both controls synchronized.
    await video.evaluate((v: HTMLVideoElement) => {
      for (const t of Array.from(v.textTracks))
        if (t.kind === "subtitles" || t.kind === "captions")
          t.mode = "disabled";
    });
    await selected(page, "Captions", "Off");
    await video.evaluate((v: HTMLVideoElement) => {
      const t = Array.from(v.textTracks).find((t) => t.language === "en");
      if (t) t.mode = "showing";
    });
    await selected(page, "Captions", "English");
    await page
      .getByRole("button", { name: "Edit track English", exact: true })
      .click();
    await page.getByLabel("Track name").fill("English SDH");
    await page.getByRole("button", { name: "Save track", exact: true }).click();
    await selected(page, "Captions", "English SDH");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(23);
    await page.getByRole("button", { name: "Add track", exact: true }).click();
    await page.getByLabel("Track type").selectOption("chapters");
    await page
      .getByLabel("Text file URL")
      .fill("https://tears-of-steel-subtitles.s3.amazonaws.com/tears-en.vtt");
    await page.getByLabel("Track name").fill("Chapters de prueba");
    await page.getByLabel("Language code").fill("en");
    await expect(
      page.getByLabel("Includes sounds and speaker names (CC)"),
    ).toHaveCount(0);
    await page
      .getByRole("button", { name: "Create track", exact: true })
      .click();
    const chapter = page.getByRole("combobox", {
      name: "Go to chapter",
      exact: true,
    });
    await expect(page.locator(".orilla-chapters")).toBeVisible({
      timeout: 30000,
    });
    await openChapters(page);
    await expect(chapter).toBeVisible();
    await expect(chapter.locator("option")).not.toHaveCount(1);
    await chapter.selectOption({ label: "You're a jerk, Thom." });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeCloseTo(23, 1);
    await capture("ready");
    const guest = await browser.newContext();
    try {
      const reader = await guest.newPage();
      await reader.goto("/");
      await reader
        .getByLabel("Email address", { exact: true })
        .fill(readerEmail);
      await reader.getByLabel("Password", { exact: true }).fill(password);
      await reader
        .getByRole("button", { name: "Sign in", exact: true })
        .click();
      await openLibraryAsset(reader, /Video de prueba de pistas/);
      await selectDetailTab(reader, "Tracks and subtitles");
      await expect(
        reader.getByRole("listitem", { name: "English SDH", exact: true }),
      ).toBeVisible();
      await expect(
        reader.getByRole("button", { name: "Add track", exact: true }),
      ).toHaveCount(0);
      await expect(
        reader.getByRole("button", { name: /Edit track|Delete track/ }),
      ).toHaveCount(0);
      await openChapters(reader);
      await expect(
        reader.getByRole("combobox", { name: "Go to chapter", exact: true }),
      ).toBeVisible();
    } finally {
      await guest.close();
    }
    await page
      .getByRole("button", { name: "Delete track English SDH", exact: true })
      .click();
    await capture("delete");
    await page.getByRole("button", { name: "Keep track", exact: true }).click();
    await expect(
      page.getByRole("listitem", { name: "English SDH", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Delete track English SDH", exact: true })
      .click();
    let deleteFailed = false;
    await page.route(`**/v1/assets/${assetId}/tracks/*`, async (route) => {
      if (route.request().method() === "DELETE" && !deleteFailed) {
        deleteFailed = true;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            message: "Could not delete the track. Try again de nuevo.",
          }),
        });
      } else await route.continue();
    });
    await page
      .getByRole("button", { name: "Delete track", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText(
      "Could not delete the track",
    );
    await page.getByRole("button", { name: "Refresh library" }).click();
    await expect(page.getByRole("alert")).toContainText(
      "Could not delete the track",
    );
    await page
      .getByRole("button", { name: "Delete track", exact: true })
      .click();
    await settings(page);
    await expect(page.getByRole("menuitem", { name: /^Captions/ })).toHaveCount(
      0,
    );
    await closeSettings(page);
    await expect(chapter).toBeVisible();
    await page.reload();
    await openLibraryAsset(page, /Video de prueba de pistas/);
    await selectDetailTab(page, "Tracks and subtitles");
    await expect(
      page.getByRole("listitem", { name: "Chapters de prueba", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("listitem", { name: "English SDH", exact: true }),
    ).toHaveCount(0);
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
            .rows[0].status,
        { timeout: 30000 },
      )
      .toBe("deleted");
  } finally {
    if (assetId) {
      await pool.query(
        "UPDATE assets SET status='deleting',generation=generation+1 WHERE id=$1 AND status NOT IN ('deleted','deleting')",
        [assetId],
      );
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                "SELECT (SELECT count(*) FROM assets WHERE id=$1 AND processing_token IS NOT NULL)+(SELECT count(*) FROM text_tracks WHERE asset_id=$1 AND processing_token IS NOT NULL) AS count",
                [assetId],
              )
            ).rows[0].count,
          { timeout: 30000 },
        )
        .toBe("0");
      await deletePrefix(`assets/${assetId}/`);
      for (const t of ["job_outbox", "asset_events"])
        await pool.query(`DELETE FROM ${t} WHERE asset_id=$1`, [assetId]);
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
