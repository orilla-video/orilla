import {
  closeUpload,
  openLibraryAsset,
  returnToLibrary,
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
test("clip editor previews bounded playback, retries a lost response once and protects readers and closed details", async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(180000);
  page.setDefaultTimeout(12000);
  const tenant = randomUUID(),
    org = randomUUID(),
    admin = randomUUID(),
    viewer = randomUUID(),
    key = randomBytes(24).toString("hex"),
    headers = { authorization: "Bearer " + key };
  const password = "Clip browser password 123!",
    email = admin + "@example.test",
    viewerEmail = viewer + "@example.test",
    dir = await mkdtemp(join(tmpdir(), "clip-editor-browser-"));
  const reader = await browser.newPage();
  let parent: string | undefined, releasePending: (() => void) | undefined;
  const login = async (p: Page, address: string) => {
    await p.goto("/");
    await p.getByLabel("Email address", { exact: true }).fill(address);
    await p.getByLabel("Password", { exact: true }).fill(password);
    await p.getByRole("button", { name: "Sign in", exact: true }).click();
  };
  const editor = page.getByRole("region", {
    name: "Trim video",
    exact: true,
  });
  const capture = async (name: string) => {
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [label, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
      await editor.scrollIntoViewIfNeeded();
      await editor.screenshot({
        path: `apps/web/.impeccable/review/clip-editor-${name}-${label}.png`,
        animations: "disabled",
      });
      await page.screenshot({
        path: `apps/web/.impeccable/review/clip-editor-${name}-${label}-context.png`,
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
      "Recortes de prueba",
    ]);
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Recortes de prueba",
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
    const source = join(dir, "source.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "4",
      "-c:v",
      "libx264",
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
      .fill("Original para recortar");
    await page.locator("input[type=file]").first().setInputFiles(source);
    await expect
      .poll(
        async () => {
          const a = (
            await (
              await request.get(config.publicUrl + "/v1/assets", { headers })
            ).json()
          ).data[0];
          parent = a?.id;
          return a?.status;
        },
        { timeout: 60000 },
      )
      .toBe("ready");
    await closeUpload(page);
    await page
      .getByRole("textbox", { name: "Search videos", exact: true })
      .fill("Original para recortar");
    await page
      .getByRole("combobox", { name: "Video status", exact: true })
      .selectOption("ready");
    await openLibraryAsset(page, /Original para recortar/);

    await editor
      .getByRole("button", { name: "Create a clip", exact: true })
      .click();
    await expect(
      editor.getByLabel("Clip title", { exact: true }),
    ).toBeFocused();
    await editor
      .getByLabel("Clip title", { exact: true })
      .fill("Fragmento elegido");
    await expect
      .poll(() =>
        page
          .locator(".detail video")
          .evaluate((v: HTMLVideoElement) => v.readyState),
      )
      .toBeGreaterThan(1);
    await page.locator(".detail video").evaluate((v: HTMLVideoElement) => {
      v.currentTime = 0.6;
    });
    await expect
      .poll(() =>
        page
          .locator(".detail video")
          .evaluate((v: HTMLVideoElement) => v.seeking),
      )
      .toBe(false);
    await editor
      .getByRole("button", { name: "Mark start here", exact: true })
      .click();
    await expect(
      editor.getByLabel("Start in seconds", { exact: true }),
    ).toHaveValue("0.600");
    await page.locator(".detail video").evaluate((v: HTMLVideoElement) => {
      v.currentTime = 2.2;
    });
    await expect
      .poll(() =>
        page
          .locator(".detail video")
          .evaluate((v: HTMLVideoElement) => v.seeking),
      )
      .toBe(false);
    await editor
      .getByRole("button", { name: "Mark end here", exact: true })
      .click();
    await expect(
      editor.getByLabel("End in seconds", { exact: true }),
    ).toHaveValue("2.200");
    await editor
      .getByRole("slider", { name: "Interval start", exact: true })
      .focus();
    await page.keyboard.press("ArrowRight");
    await expect(
      editor.getByLabel("Start in seconds", { exact: true }),
    ).toHaveValue("0.601");
    await editor.getByLabel("Start in seconds", { exact: true }).fill("0");
    await editor.getByLabel("End in seconds", { exact: true }).fill("3.8");
    // A late play() resolution from a cancelled preview must not pause the next one.
    await page.locator(".detail video").evaluate((v: HTMLVideoElement) => {
      const original = v.play;
      const gate = new Promise<void>((resolve) => {
        (window as unknown as { releaseClipPlay: () => void }).releaseClipPlay =
          resolve;
      });
      v.play = function () {
        v.play = original;
        return original.call(v).then(() => gate);
      };
    });
    await editor
      .getByRole("button", { name: "Preview clip", exact: true })
      .click();
    await expect
      .poll(() =>
        page
          .locator(".detail video")
          .evaluate((v: HTMLVideoElement) => v.paused),
      )
      .toBe(false);
    await editor
      .getByRole("button", { name: "Stop preview", exact: true })
      .click();
    await editor
      .getByRole("button", { name: "Preview clip", exact: true })
      .click();
    await expect
      .poll(() =>
        page
          .locator(".detail video")
          .evaluate((v: HTMLVideoElement) => v.paused),
      )
      .toBe(false);
    await page.evaluate(async () => {
      (window as unknown as { releaseClipPlay: () => void }).releaseClipPlay();
      await new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r())),
      );
    });
    expect(
      await page
        .locator(".detail video")
        .evaluate((v: HTMLVideoElement) => v.paused),
    ).toBe(false);
    await editor
      .getByRole("button", { name: "Close clip editor", exact: true })
      .click();
    expect(
      await page
        .locator(".detail video")
        .evaluate((v: HTMLVideoElement) => v.paused),
    ).toBe(true);
    await expect(
      editor.getByRole("button", { name: "Create a clip", exact: true }),
    ).toBeFocused();
    await editor
      .getByRole("button", { name: "Create a clip", exact: true })
      .click();
    await editor.getByLabel("Start in seconds", { exact: true }).fill("1.2");
    await editor.getByLabel("End in seconds", { exact: true }).fill("1.9");
    await expect(
      editor.getByText("Clip duration: 0.7 s", { exact: true }),
    ).toBeVisible();
    await expect
      .poll(() =>
        page
          .locator(".detail video")
          .evaluate((v: HTMLVideoElement) => v.readyState),
      )
      .toBeGreaterThan(1);
    await editor
      .getByRole("button", { name: "Preview clip", exact: true })
      .click();
    await expect
      .poll(() =>
        page
          .locator(".detail video")
          .evaluate((v: HTMLVideoElement) => v.paused),
      )
      .toBe(false);
    await expect
      .poll(() =>
        page
          .locator(".detail video")
          .evaluate((v: HTMLVideoElement) => v.paused),
      )
      .toBe(true);
    const time = await page
      .locator(".detail video")
      .evaluate((v: HTMLVideoElement) => v.currentTime);
    expect(time).toBeGreaterThanOrEqual(1.85);
    expect(time).toBeLessThan(2.05);
    await capture("range");
    await editor.getByLabel("End in seconds", { exact: true }).fill("1.3");
    await expect(
      editor.getByRole("button", { name: "Create private clip", exact: true }),
    ).toBeDisabled();
    await expect(editor.getByRole("alert")).toContainText("0.5");
    await capture("invalid");
    await editor.getByLabel("End in seconds", { exact: true }).fill("1.9");
    // The server accepts the first request, but its response is lost. Retry must find the same asset.
    let lost = false;
    await page.route("**/v1/assets/*/clips", async (route) => {
      if (!lost) {
        lost = true;
        const response = await route.fetch();
        expect(response.status()).toBe(201);
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            message: "Could not confirm the clip. Try again.",
          }),
        });
      } else await route.continue();
    });
    await editor
      .getByRole("button", { name: "Create private clip", exact: true })
      .click();
    await expect(editor.getByRole("alert")).toContainText("Could not confirm");
    await capture("retry");
    await editor
      .getByRole("button", { name: "Create private clip", exact: true })
      .click();
    await expect(page.locator("h1#detail-title")).toHaveText(
      "Fragmento elegido",
    );
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT status FROM assets WHERE source_asset_id=$1 AND title='Fragmento elegido'",
              [parent],
            )
          ).rows[0]?.status,
        { timeout: 60000 },
      )
      .toBe("ready");
    await expect(page.locator(".detail-facts .status")).toHaveText("Ready");
    await returnToLibrary(page);
    await expect(
      page.getByRole("textbox", { name: "Search videos", exact: true }),
    ).toHaveValue("");
    await expect(
      page.getByRole("combobox", { name: "Video status", exact: true }),
    ).toHaveValue("all");
    const clips = (
      await pool.query(
        "SELECT id,duration FROM assets WHERE source_asset_id=$1 AND title='Fragmento elegido'",
        [parent],
      )
    ).rows;
    expect(clips).toHaveLength(1);
    expect(Number(clips[0].duration)).toBeCloseTo(0.7, 1);
    expect(
      (
        await pool.query("SELECT id FROM playback_ids WHERE asset_id=$1", [
          clips[0].id,
        ])
      ).rowCount,
    ).toBe(0);
    await page.unroute("**/v1/assets/*/clips");
    await login(reader, viewerEmail);
    await openLibraryAsset(reader, /Original para recortar/);
    await expect(
      reader.getByRole("region", { name: "Trim video" }),
    ).toHaveCount(0);
    await openLibraryAsset(page, /Original para recortar/);
    await editor
      .getByRole("button", { name: "Create a clip", exact: true })
      .click();
    await editor
      .getByLabel("Clip title", { exact: true })
      .fill("Clip creado tras cerrar");
    let entered!: () => void, finished!: () => void;
    const started = new Promise<void>((r) => {
        entered = r;
      }),
      done = new Promise<void>((r) => {
        finished = r;
      }),
      gate = new Promise<void>((r) => {
        releasePending = r;
      });
    await page.route("**/v1/assets/*/clips", async (route) => {
      try {
        const response = await route.fetch();
        entered();
        await gate;
        await route.fulfill({ response });
      } catch {
        /* Closing aborts browser request after server acceptance. */
      } finally {
        finished();
      }
    });
    await editor
      .getByRole("button", { name: "Create private clip", exact: true })
      .click();
    await started;
    await page
      .getByRole("button", { name: "Close details", exact: true })
      .click();
    releasePending!();
    await done;
    await page.evaluate(
      () =>
        new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        ),
    );
    await expect(page.locator(".detail")).toHaveCount(0);
  } finally {
    releasePending?.();
    await reader.close();
    await page.close();
    const ids = (
      await pool.query(
        "SELECT id FROM assets WHERE tenant_id=$1 ORDER BY source_asset_id NULLS LAST",
        [tenant],
      )
    ).rows.map((r) => r.id);
    for (const id of ids) {
      await request.delete(`${config.publicUrl}/v1/assets/${id}`, { headers });
      await expect
        .poll(
          async () =>
            (await pool.query("SELECT status FROM assets WHERE id=$1", [id]))
              .rows[0]?.status,
          { timeout: 60000 },
        )
        .toBe("deleted");
      await deletePrefix(`assets/${id}/`);
    }
    for (const table of ["job_outbox", "asset_events"])
      await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
        ids,
      ]);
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
