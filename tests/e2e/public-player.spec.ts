import {
  settings,
  submenu,
  choose,
  selected,
  closeSettings,
  openChapters,
} from "./fixtures/player-controls.js";
import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Mux from "@mux/ts";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";
import type { OrillaPlayerElement } from "../../packages/player/src/element";

test("quality selection and packaged player work outside dashboard, renew and disconnect cleanly", async ({
  page,
  request,
  browser,
}) => {
  test.setTimeout(240000);
  page.setDefaultTimeout(20000);
  const tenant = randomUUID(),
    token = randomUUID(),
    secret = randomBytes(32).toString("hex"),
    bearer = randomBytes(32).toString("hex");
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Componente de pruebas",
  ]);
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(bearer).digest("hex"),
    tenant,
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
  const sdk = new Mux({
    tokenId: token,
    tokenSecret: secret,
    baseURL: config.publicUrl,
    maxRetries: 0,
  });
  const dir = await mkdtemp(join(tmpdir(), "public-player-"));
  let assetId: string | undefined, keyId: string | undefined;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    if (path === "/") {
      res.setHeader("Content-Type", "text/html");
      res.end(
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Test del componente</title><style>body{margin:0;background:#f5f7f6;font:16px sans-serif;color:#192f36}main{max-width:800px;margin:32px auto;padding:16px}h1{font-size:24px}button{background:red!important;font-size:100px!important}</style><main><h1>Player independiente</h1><p>Video sintético de prueba · integración HTML</p><orilla-player></orilla-player></main><script type="module" src="/orilla-player.js"></script></html>',
      );
      return;
    }
    if (!/^\/[\w.-]+\.js$/.test(path)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    try {
      res.setHeader("Content-Type", "text/javascript");
      res.end(await readFile(join("dist/player/element", path.slice(1))));
    } catch {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const capture = async (name: string, target = page) => {
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [suffix, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await target.setViewportSize({ width, height });
      await target.evaluate(async () => {
        await document.fonts.ready;
        scrollTo(0, 0);
      });
      if (name === "quality") {
        await closeSettings(target);
        await submenu(target, "Quality");
        const quality = target.getByRole("menuitemradio", {
          name: "360p",
          exact: true,
        });
        await quality.focus();
        await expect(quality).toBeInViewport();
      }
      await target.screenshot({
        path: `apps/web/.impeccable/review/player-${name}-${suffix}.png`,
        fullPage: true,
        animations: "disabled",
      });
      expect(
        await target.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
    if (name === "quality") await closeSettings(target);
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
      "testsrc2=size=1280x720:rate=30",
      "-t",
      "24",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "2",
      path,
    ]);
    const upload = await sdk.video.uploads.create({
      cors_origin: "*",
      new_asset_settings: {
        playback_policies: ["public", "signed"],
        meta: { title: "Test de calidad y componente" },
      },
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
    const asset = await sdk.video.assets.retrieve(assetId!);
    const publicId = asset.playback_ids!.find((p) => p.policy === "public")!.id,
      signedId = asset.playback_ids!.find((p) => p.policy === "signed")!.id;
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in with an API key" }).click();
    await page.getByLabel("API key", { exact: true }).fill(bearer);
    await page.getByRole("button", { name: "Open library" }).click();
    await page
      .getByRole("button", { name: /Test de calidad y componente/ })
      .click();
    await submenu(page, "Quality");
    await expect(page.getByRole("menuitemradio")).toHaveCount(4);
    await expect(
      page.getByRole("menuitemradio", { name: /Auto/ }),
    ).toHaveAttribute("aria-checked", "true");
    await closeSettings(page);
    await choose(page, "Quality", "360p");
    const panelVideo = page.locator("video");
    await panelVideo.evaluate((v: HTMLVideoElement) => {
      v.currentTime = 7;
      v.muted = true;
      return v.play();
    });
    await expect
      .poll(() => panelVideo.evaluate((v: HTMLVideoElement) => v.videoHeight), {
        timeout: 20000,
      })
      .toBe(360);
    await panelVideo.evaluate((v: HTMLVideoElement) => v.pause());
    await expect(page.getByAltText("Video thumbnail")).toBeVisible({
      timeout: 60000,
    });
    await capture("quality");
    const before = await panelVideo.evaluate(
      (v: HTMLVideoElement) => v.currentTime,
    );
    await page
      .getByRole("button", { name: "Renew playback", exact: true })
      .click();
    await selected(page, "Quality", "360p");
    await expect
      .poll(() => panelVideo.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeCloseTo(before, 0);
    await choose(page, "Quality", /Auto/);
    await selected(page, "Quality", /Auto/);
    const context = await browser.newContext();
    try {
      const external = await context.newPage();
      external.setDefaultTimeout(20000);
      const errors: string[] = [];
      external.on("pageerror", (e) => errors.push(e.message));
      await external.goto(origin);
      await external.evaluate(() =>
        customElements.whenDefined("orilla-player"),
      );
      await external.evaluate(
        ({ api, id }) => {
          const el = document.querySelector("orilla-player")!;
          el.setAttribute("src", `${api}/stream/${id}.m3u8`);
          el.setAttribute("playback-id", id);
          el.setAttribute(
            "poster",
            `${api}/image/${id}/thumbnail.jpg?width=640`,
          );
          el.setAttribute("storyboard", `${api}/image/${id}/storyboard.json`);
        },
        { api: config.publicUrl, id: publicId },
      );
      const video = external.locator("orilla-player video");
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), {
          timeout: 20000,
        })
        .toBeGreaterThanOrEqual(2);
      await choose(external, "Quality", "720p");
      await external.evaluate(() => {
        const el = document.querySelector("orilla-player")!;
        el.muted = true;
        el.currentTime = 13;
        return el.play();
      });
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoHeight), {
          timeout: 20000,
        })
        .toBe(720);
      await external.evaluate(() =>
        document.querySelector("orilla-player")!.pause(),
      );
      expect(
        await external
          .getByRole("button", { name: "Play", exact: true })
          .evaluate((el) => getComputedStyle(el).backgroundColor),
      ).not.toBe("rgb(255, 0, 0)");
      await external
        .getByRole("button", { name: "Enter fullscreen", exact: true })
        .click();
      await expect(
        external.getByRole("button", {
          name: "Exit fullscreen",
          exact: true,
        }),
      ).toBeVisible();
      await external
        .getByRole("button", {
          name: "Exit fullscreen",
          exact: true,
        })
        .click();
      await expect
        .poll(
          () =>
            video.evaluate((v: HTMLVideoElement) =>
              v.poster.startsWith("blob:"),
            ),
          { timeout: 60000 },
        )
        .toBe(true);
      await capture("standalone", external);
      // Signed playback uses its own token. Expiration asks the host for a replacement descriptor.
      const key = await sdk.system.signingKeys.create();
      keyId = key.id;
      const signedToken = await sdk.jwt.signPlaybackId(signedId, {
        keyId: key.id,
        keySecret: key.private_key!,
        expiration: "5m",
      });
      const descriptor = {
        playbackId: signedId,
        url: `${config.publicUrl}/stream/${signedId}.m3u8?token=${signedToken}`,
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      };
      await external.evaluate((d) => {
        const el = document.querySelector("orilla-player")!;
        el.descriptor = d;
      }, descriptor);
      await selected(external, "Quality", /Auto/);
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
        .toBeGreaterThanOrEqual(2);
      await external.evaluate((d) => {
        const el = document.querySelector("orilla-player")!;
        el.addEventListener(
          "orilla-renew-request",
          () => el.setAttribute("data-renew-requested", "true"),
          { once: true },
        );
        el.descriptor = {
          ...d,
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        };
      }, descriptor);
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
        .toBeGreaterThanOrEqual(2);
      await external.evaluate(() =>
        document.querySelector("orilla-player")!.play(),
      );
      await expect(external.locator("orilla-player")).toHaveAttribute(
        "data-renew-requested",
        "true",
      );
      await external.evaluate((d) => {
        document.querySelector("orilla-player")!.descriptor = d;
      }, descriptor);
      await expect(
        external.getByText(
          "The playback link has expired. Request a new link to continue.",
          { exact: true },
        ),
      ).toHaveCount(0);
      await external.evaluate(() => {
        const el = document.querySelector("orilla-player")!;
        el.setAttribute("data-error-count", "0");
        el.addEventListener("error", () =>
          el.setAttribute(
            "data-error-count",
            String(Number(el.getAttribute("data-error-count")) + 1),
          ),
        );
      });
      await sdk.video.assets.deletePlaybackId(asset.id, signedId);
      expect((await request.get(descriptor.url)).status()).toBe(404);
      await external.evaluate((d) => {
        document.querySelector("orilla-player")!.descriptor = {
          ...d,
          playbackId: "revoked-probe",
        };
      }, descriptor);
      await expect(external.locator("orilla-player")).toHaveAttribute(
        "data-error-count",
        "1",
        { timeout: 20000 },
      );
      await external.evaluate(() => {
        const el = document.querySelector("orilla-player")!;
        (window as unknown as { detached: OrillaPlayerElement }).detached = el;
        el.remove();
      });
      await expect
        .poll(() =>
          external.evaluate(
            () =>
              (
                window as unknown as { detached: OrillaPlayerElement }
              ).detached.shadowRoot!.querySelector("video") === null,
          ),
        )
        .toBe(true);
      await external.evaluate(() => {
        const el = (window as unknown as { detached: OrillaPlayerElement })
          .detached;
        el.descriptor = undefined;
        document.querySelector("main")!.append(el);
      });
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
        .toBeGreaterThanOrEqual(2);
      expect(errors).toEqual([]);
      expect(
        await external.evaluate(
          () => JSON.stringify(localStorage) + JSON.stringify(sessionStorage),
        ),
      ).not.toContain(signedToken);

      const react = await context.newPage();
      react.setDefaultTimeout(20000);
      await react.goto(
        config.webOrigin +
          "/@fs" +
          process.cwd() +
          "/tests/e2e/fixtures/player-react.html",
      );
      await react.waitForFunction(() => Boolean(window.playerHarness));
      const source = {
        playbackId: publicId,
        url: `${config.publicUrl}/stream/${publicId}.m3u8`,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      };
      await react.evaluate(
        (d) => window.playerHarness.setDescriptor(d),
        source,
      );
      await expect(
        react.getByRole("button", { name: "Play", exact: true }),
      ).toBeEnabled();
      await react.getByRole("button", { name: "Play", exact: true }).click();
      await expect
        .poll(() => react.evaluate(() => window.playerHarness.renewRequested))
        .toBe(true);
      expect(await react.evaluate(() => window.playerHarness.submissions)).toBe(
        0,
      );
      await react.evaluate(
        (d) =>
          window.playerHarness.setDescriptor({
            ...d,
            playbackId: "replacement",
            expiresAt: undefined,
          }),
        source,
      );
      await expect
        .poll(() =>
          react
            .locator("video")
            .evaluate((v: HTMLVideoElement) => v.readyState),
        )
        .toBeGreaterThanOrEqual(2);
      await react.evaluate(() => window.playerHarness.resolveRenew(false));
      await react.waitForTimeout(100);
      await expect(
        react.getByText(
          "The playback link has expired. Request a new link to continue.",
          { exact: true },
        ),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  } finally {
    if (keyId) await sdk.system.signingKeys.delete(keyId).catch(() => {});
    if (assetId) {
      await sdk.video.assets.delete(assetId).catch(() => {});
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                "SELECT processing_token FROM assets WHERE id=$1",
                [assetId],
              )
            ).rows[0]?.processing_token,
          { timeout: 30000 },
        )
        .toBeNull();
      await deletePrefix(`assets/${assetId}/`);
      for (const table of ["job_outbox", "asset_events"])
        await pool.query(`DELETE FROM ${table} WHERE asset_id=$1`, [assetId]);
      await pool.query("DELETE FROM assets WHERE id=$1", [assetId]);
    }
    await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
