import {
  settings,
  submenu,
  choose,
  selected,
  closeSettings,
  openChapters,
} from "./fixtures/player-controls.js";
import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import Mux from "@mux/ts";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import {
  deletePrefix,
  uploadFile,
} from "../../packages/core/infrastructure/storage.js";
type PlayerClient = {
  on: (name: string, callback: (value?: unknown) => void) => void;
  off: (name: string, callback?: (value?: unknown) => void) => void;
  play: () => void;
  pause: () => void;
  mute: () => void;
  setVolume: (n: number) => void;
  getVolume: (cb: (n: number) => void) => void;
  getPaused: (cb: (b: boolean) => void) => void;
  getDuration: (cb: (n: number) => void) => void;
  setCurrentTime: (n: number) => void;
  getCurrentTime: (cb: (n: number) => void) => void;
  setLoop: (b: boolean) => void;
  getLoop: (cb: (b: boolean) => void) => void;
};
declare global {
  interface Window {
    embedClient: PlayerClient;
    playerjs: { Player: new (el: HTMLIFrameElement) => PlayerClient };
    embedReady: boolean;
    embedTimes: unknown[];
    embedErrors: unknown[];
  }
}

test("hosted iframe plays public and signed video and interoperates with the official Player.js client", async ({
  page,
  request,
}) => {
  test.setTimeout(240000);
  page.setDefaultTimeout(20000);
  const tenant = randomUUID(),
    tokenId = randomUUID(),
    secret = randomBytes(24).toString("hex");
  let assetId: string | undefined, keyId: string | undefined;
  const dir = await mkdtemp(join(tmpdir(), "embed-player-"));
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Iframe integration tests",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      tokenId,
      hashSecret(secret),
      tenant,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  const sdk = new Mux({
    tokenId,
    tokenSecret: secret,
    baseURL: config.publicUrl,
    maxRetries: 0,
  });
  const script = await readFile(
    createRequire(import.meta.url).resolve("player.js"),
  );
  const server = createServer((req, res) => {
    if (req.url === "/player.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(script);
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(
      '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Integración iframe</title><style>body{margin:0;background:#f5f7f6;font:16px/1.7 sans-serif;color:#192f36}main{max-width:900px;margin:24px auto;padding:16px}h1{font-size:24px;margin:0 0 12px}p{margin:0 0 20px}iframe#player{display:block;width:100%;aspect-ratio:16/9;border:0}</style><main><h1>Video insertado</h1><p>Video sintético de prueba · iframe en otro sitio</p></main><script src="/player.js"></script></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const frame = () => page.frameLocator("#player");
  const mount = async (url: string, noReferrer = false, immediate = false) => {
    await page.goto(origin);
    await page.evaluate(
      ({ url, noReferrer, immediate }) => {
        const iframe = document.createElement("iframe");
        iframe.id = "player";
        iframe.title = "Video de prueba";
        iframe.allow = "autoplay; fullscreen; picture-in-picture";
        if (noReferrer) iframe.referrerPolicy = "no-referrer";
        iframe.src = url;
        document.querySelector("main")!.append(iframe);
        window.embedReady = false;
        window.embedTimes = [];
        window.embedErrors = [];
        window.embedClient = new window.playerjs.Player(iframe);
        window.embedClient.on("ready", () => {
          window.embedReady = true;
          if (immediate) {
            window.embedClient.setCurrentTime(8);
            window.embedClient.mute();
            window.embedClient.play();
          }
          window.embedClient.on("error", (e) => window.embedErrors.push(e));
          window.embedClient.on("timeupdate", (v) => window.embedTimes.push(v));
        });
      },
      { url, noReferrer, immediate },
    );
  };
  const capture = async (name: string) => {
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [suffix, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      if (name === "settings") {
        await closeSettings(frame());
        await settings(frame());
      }
      await frame()
        .locator("body")
        .evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
      await page.screenshot({
        path: `apps/web/.impeccable/review/embed-${name}-${suffix}.png`,
        fullPage: true,
        animations: "disabled",
      });
      expect(
        await frame()
          .locator("body")
          .evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      ).toBe(true);
    }
  };
  try {
    const source = join(dir, "source.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30",
      "-t",
      "12",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "2",
      source,
    ]);
    const upload = await sdk.video.uploads.create({
      cors_origin: "*",
      new_asset_settings: { playback_policies: ["public", "signed"] },
    });
    expect(
      (
        await request.put(upload.url!, {
          data: await readFile(source),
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
    const asset = await sdk.video.assets.retrieve(assetId);
    const pub = asset.playback_ids!.find((p) => p.policy === "public")!.id,
      signed = asset.playback_ids!.find((p) => p.policy === "signed")!.id;
    for (const textType of ["subtitles", "chapters"]) {
      const id = randomUUID(),
        prefix = `assets/${assetId}/embed-fixture/${id}`,
        file = join(dir, id + ".vtt");
      await writeFile(
        file,
        "WEBVTT\n\n00:00.000 --> 00:06.000\nInicio de prueba\n\n00:06.000 --> 00:12.000\nSegunda escena\n",
      );
      await uploadFile(prefix + "/track.vtt", file);
      await pool.query(
        "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,status,output_prefix) VALUES($1,$2,$3,'es',$4,'ready',$5)",
        [
          id,
          assetId,
          textType,
          textType === "chapters" ? "Chapters de prueba" : "Español de prueba",
          prefix,
        ],
      );
    }
    const publicUrl = `${config.publicUrl}/embed/${pub}?muted=true&start-time=3&loop=false&autoplay=false`;
    const response = await request.get(publicUrl);
    expect(response.status()).toBe(200);
    expect(response.headers()["referrer-policy"]).toBe("no-referrer");
    expect(response.headers()["content-security-policy"]).toContain(
      "script-src 'self'",
    );
    expect(response.headers()["cache-control"]).toContain("no-store");
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await mount(publicUrl);
    await expect.poll(() => page.evaluate(() => window.embedReady)).toBe(true);
    const video = frame().locator("video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeCloseTo(3, 0);
    expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
    expect(
      await page.evaluate(
        () =>
          new Promise<number>((resolve) =>
            window.embedClient.getDuration(resolve),
          ),
      ),
    ).toBeCloseTo(12, 0);
    await page.evaluate(() => {
      window.embedClient.setVolume(35);
      window.embedClient.setLoop(true);
    });
    expect(
      await page.evaluate(
        () =>
          new Promise<number>((resolve) =>
            window.embedClient.getVolume(resolve),
          ),
      ),
    ).toBe(35);
    expect(
      await page.evaluate(
        () =>
          new Promise<boolean>((resolve) =>
            window.embedClient.getLoop(resolve),
          ),
      ),
    ).toBe(true);
    await page.evaluate(() => window.embedClient.play());
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(3.2);
    await page.evaluate(() => window.embedClient.pause());
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.paused))
      .toBe(true);
    await page.evaluate(() => window.embedClient.setCurrentTime(7));
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeCloseTo(7, 0);
    expect(await page.evaluate(() => window.embedTimes.length)).toBeGreaterThan(
      0,
    );
    // A sibling frame has the same origin as the embedding parent, but is not that parent.
    await page.evaluate(() => {
      const peer = document.createElement("iframe");
      peer.id = "peer";
      peer.hidden = true;
      peer.src = "about:blank";
      document.body.append(peer);
    });
    await page
      .frameLocator("#peer")
      .locator("html")
      .evaluate(() => {
        (
          window.parent.document.querySelector("#player") as HTMLIFrameElement
        ).contentWindow!.postMessage(
          JSON.stringify({
            context: "player.js",
            version: "0.0.11",
            method: "play",
          }),
          "*",
        );
      });
    await page.waitForTimeout(150);
    expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
    await expect
      .poll(
        () =>
          video.evaluate((v: HTMLVideoElement) => v.poster.startsWith("blob:")),
        { timeout: 60000 },
      )
      .toBe(true);
    await capture("player");
    await choose(frame(), "Captions", /Español de prueba/);
    await openChapters(frame());
    await expect(
      frame()
        .getByRole("combobox", { name: "Go to chapter", exact: true })
        .locator("option"),
    ).toHaveCount(3);
    await frame()
      .getByRole("combobox", { name: "Go to chapter", exact: true })
      .selectOption({ label: "Segunda escena" });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeCloseTo(6, 0);
    await video.evaluate(
      (v: HTMLVideoElement) =>
        new Promise<void>((resolve) => {
          v.addEventListener("seeked", () => resolve(), { once: true });
          v.currentTime = 7;
        }),
    );

    await capture("chapters");
    await frame().locator(".orilla-chapters summary").click();
    await capture("settings");
    await closeSettings(frame());
    await frame()
      .locator("video")
      .hover({ position: { x: 10, y: 10 } });
    await capture("captions");
    await frame()
      .getByRole("button", { name: "Enter fullscreen", exact: true })
      .click();
    await expect(
      frame().getByRole("button", {
        name: "Exit fullscreen",
        exact: true,
      }),
    ).toBeVisible();
    await frame()
      .getByRole("button", { name: "Exit fullscreen", exact: true })
      .click();
    // A failed HLS request must not leave the Player.js handshake or errors pending forever.
    await page.route(`${config.publicUrl}/stream/${pub}.m3u8`, (route) =>
      route.fulfill({ status: 403, body: "Unavailable" }),
    );
    await mount(publicUrl);
    await expect.poll(() => page.evaluate(() => window.embedReady)).toBe(true);
    await expect
      .poll(() => page.evaluate(() => window.embedErrors.length), {
        timeout: 20000,
      })
      .toBeGreaterThan(0);
    await page.unroute(`${config.publicUrl}/stream/${pub}.m3u8`);
    await mount(publicUrl, false, true);
    await expect
      .poll(() =>
        frame()
          .locator("video")
          .evaluate((v: HTMLVideoElement) => v.currentTime),
      )
      .toBeGreaterThan(8.2);
    await page.evaluate(() => window.embedClient.pause());
    const key = await sdk.system.signingKeys.create();
    keyId = key.id;
    const signedToken = await sdk.jwt.signPlaybackId(signed, {
      keyId: key.id,
      keySecret: key.private_key!,
      expiration: "5m",
    });
    const signedUrl = `${config.publicUrl}/embed/${signed}?playback-token=${signedToken}&muted=true&autoplay=true`;
    await mount(signedUrl, true);
    await expect.poll(() => page.evaluate(() => window.embedReady)).toBe(true);
    await expect
      .poll(() =>
        frame()
          .locator("video")
          .evaluate((v: HTMLVideoElement) => v.currentTime),
      )
      .toBeGreaterThan(0.1);
    expect(
      await frame()
        .locator("video")
        .evaluate((v: HTMLVideoElement) => v.getAttribute("poster")),
    ).toBeNull();
    expect(
      await page.evaluate(
        () => JSON.stringify(localStorage) + JSON.stringify(sessionStorage),
      ),
    ).not.toContain(signedToken);
    const shortToken = await sdk.jwt.signPlaybackId(signed, {
      keyId: key.id,
      keySecret: key.private_key!,
      expiration: "10s",
    });
    await mount(
      `${config.publicUrl}/embed/${signed}?playback-token=${shortToken}&muted=true&autoplay=true`,
    );
    await expect
      .poll(() =>
        frame()
          .locator("video")
          .evaluate((v: HTMLVideoElement) => v.currentTime),
      )
      .toBeGreaterThan(0.1);
    await page.waitForTimeout(2000);
    await expect(
      frame().getByText(
        "The playback link has expired. Request a new link to continue.",
        { exact: true },
      ),
    ).toHaveCount(0);
    await expect(
      frame().getByText(
        "The playback link has expired. Request a new link to continue.",
        { exact: true },
      ),
    ).toBeVisible({ timeout: 12000 });
    await sdk.system.signingKeys.delete(key.id);
    keyId = undefined;
    await mount(signedUrl);
    await expect(frame().getByRole("alert")).toContainText(
      "The link has expired",
    );
    await expect
      .poll(() =>
        page.evaluate(() => window.embedReady && window.embedErrors.length > 0),
      )
      .toBe(true);
    await capture("expired");
    await mount(`${config.publicUrl}/embed/missing`);
    await expect(frame().getByRole("alert")).toContainText(
      "no longer available",
    );
    expect(pageErrors).toEqual([]);
  } finally {
    await page.goto("about:blank");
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
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
