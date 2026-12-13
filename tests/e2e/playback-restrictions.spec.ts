import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import {
  Orilla,
  signPlaybackToken,
  uploadFile,
} from "../../packages/sdk/dist/index.js";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";

test("restricted parent iframe plays through a bound context, retains Player.js and obeys current rules", async ({
  page,
  request,
}) => {
  const tenant = randomUUID(),
    token = randomUUID(),
    secret = randomBytes(24).toString("hex"),
    dir = await mkdtemp(join(tmpdir(), "restricted-iframe-browser-"));
  const sdk = new Orilla({
    baseURL: config.publicUrl,
    tokenId: token,
    tokenSecret: secret,
  });
  let assetId: string | undefined;
  const script = await readFile(
    createRequire(import.meta.url).resolve("player.js"),
    "utf8",
  );
  let delegatedHLS = "";
  const seen: { path: string; context: boolean; referrer?: string }[] = [];
  const responses: { path: string; status: number }[] = [];
  page.on("response", (response) => {
    const u = new URL(response.url());
    if (u.origin === new URL(config.publicUrl).origin)
      responses.push({ path: u.pathname, status: response.status() });
  });
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (
      url.origin === new URL(config.publicUrl).origin &&
      /^\/(stream|image|playback)\//.test(url.pathname)
    ) {
      seen.push({
        path: url.pathname,
        context: url.searchParams.has("embed-context"),
        referrer: req.headers().referer,
      });
      if (
        url.pathname.startsWith("/stream/") &&
        url.pathname.endsWith(".m3u8") &&
        !delegatedHLS
      )
        delegatedHLS = req.url();
    }
  });
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(
      "<!doctype html><html><head><title>Restriction fixture</title></head><body><main></main></body></html>",
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const parentPort = (server.address() as { port: number }).port;
  const mount = async (url: string, parent = "allowed", noReferrer = false) => {
    delegatedHLS = "";
    seen.length = 0;
    await page.goto(
      `http://${parent === "allowed" ? "localhost" : "127.0.0.1"}:${parentPort}/watch`,
    );
    await page.addScriptTag({ content: script });
    await page.evaluate(
      ({ url, noReferrer }) => {
        window.embedReady = false;
        const iframe = document.createElement("iframe");
        iframe.id = "restricted";
        iframe.title = "Restricted video";
        iframe.style.width = "640px";
        iframe.style.height = "360px";
        iframe.allow = "autoplay; fullscreen";
        if (noReferrer) iframe.referrerPolicy = "no-referrer";
        iframe.src = url;
        document.querySelector("main")!.append(iframe);
        window.embedClient = new window.playerjs.Player(iframe);
        window.embedClient.on("ready", () => {
          window.embedReady = true;
          window.embedClient.mute();
          window.embedClient.play();
        });
      },
      { url, noReferrer },
    );
  };
  try {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Playback restrictions browser",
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
      "testsrc2=size=640x360:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100",
      "-t",
      "8",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "1",
      "-c:a",
      "aac",
      file,
    ]);
    const upload = await sdk.uploads.create({
      cors_origin: config.webOrigin,
      new_asset_settings: { playback_policies: ["signed"] },
    });
    await uploadFile(upload.url!, await readFile(file));
    assetId = (await sdk.uploads.retrieve(upload.id)).asset_id!;
    await expect
      .poll(async () => (await sdk.assets.retrieve(assetId!)).status, {
        timeout: 90000,
      })
      .toBe("ready");
    const asset = await sdk.assets.retrieve(assetId),
      playback = asset.playback_ids![0].id,
      key = await sdk.signingKeys.create();
    const rule = await sdk.playbackRestrictions.create({
      referrer: { allowed_domains: ["localhost"] },
      user_agent: {
        allow_no_user_agent: false,
        allow_high_risk_user_agent: false,
      },
    });
    const tokens = await Promise.all(
      (["v", "t", "s"] as const).map((audience) =>
        signPlaybackToken(playback, key, {
          audience,
          playbackRestrictionId: rule.id,
          expiresIn: 300,
        }),
      ),
    );
    const embed = new URL(sdk.media.embedURL(playback, tokens[0]));
    embed.searchParams.set("thumbnail-token", tokens[1]);
    embed.searchParams.set("storyboard-token", tokens[2]);
    embed.searchParams.set("autoplay", "true");
    embed.searchParams.set("muted", "true");
    await mount(embed.toString());
    await expect
      .poll(() => page.evaluate(() => window.embedReady), { timeout: 30000 })
      .toBe(true);
    const video = page.frameLocator("#restricted").locator("video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), {
        timeout: 30000,
      })
      .toBeGreaterThan(0.1);
    await expect
      .poll(
        () =>
          video.evaluate((v: HTMLVideoElement) => v.poster.startsWith("blob:")),
        { timeout: 30000 },
      )
      .toBe(true);
    await page.evaluate(() => window.embedClient.pause());
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.paused))
      .toBe(true);
    await page
      .frameLocator("#restricted")
      .getByRole("slider", { name: "Seek", exact: true })
      .hover();
    await expect
      .poll(
        () =>
          page
            .frameLocator("#restricted")
            .locator("img")
            .evaluateAll((images) =>
              images.some(
                (img) =>
                  (img as HTMLImageElement).currentSrc.includes(
                    "/storyboard.",
                  ) && (img as HTMLImageElement).naturalWidth > 0,
              ),
            ),
        { timeout: 30000 },
      )
      .toBe(true);
    expect(seen.some((r) => r.path.startsWith("/stream/") && r.context)).toBe(
      true,
    );
    expect(
      seen
        .filter((r) => r.path.startsWith("/stream/"))
        .every(
          (r) =>
            r.context && r.referrer === new URL(config.publicUrl).origin + "/",
        ),
    ).toBe(true);
    expect(
      (
        await request.get(sdk.media.hlsURL(playback, tokens[0]), {
          headers: { referer: "http://denied.localhost/watch" },
        })
      ).status(),
    ).toBe(403);
    await sdk.playbackRestrictions.updateReferrer(rule.id, {
      allowed_domains: [],
    });
    const frame = page
      .frames()
      .find((f) => new URL(f.url()).pathname === `/embed/${playback}`)!;
    expect(
      await frame.evaluate(
        async (url) => (await fetch(url, { cache: "no-store" })).status,
        delegatedHLS,
      ),
    ).toBe(403);
    await sdk.playbackRestrictions.updateReferrer(rule.id, {
      allowed_domains: ["localhost"],
    });
    const denied = page.waitForResponse(
      (r) => new URL(r.url()).pathname === `/embed/${playback}`,
    );
    await mount(embed.toString(), "denied");
    expect((await denied).status()).toBe(403);
    const missing = page.waitForResponse(
      (r) => new URL(r.url()).pathname === `/embed/${playback}`,
    );
    await mount(embed.toString(), "allowed", true);
    expect((await missing).status()).toBe(403);
    await sdk.playbackRestrictions.updateReferrer(rule.id, {
      allowed_domains: ["localhost"],
      allow_no_referrer: true,
    });
    await mount(embed.toString(), "allowed", true);
    await expect
      .poll(
        () =>
          page
            .frameLocator("#restricted")
            .locator("video")
            .evaluate((v: HTMLVideoElement) => v.currentTime),
        { timeout: 30000 },
      )
      .toBeGreaterThan(0.1);
    await sdk.playbackRestrictions.delete(rule.id);
    expect(
      (
        await request.get(sdk.media.hlsURL(playback, tokens[0]), {
          headers: { referer: "http://allowed.localhost/" },
        })
      ).status(),
    ).toBe(403);
  } finally {
    await writeFile(
      ".local/playback-restrictions-browser-observation.json",
      JSON.stringify(
        {
          responses,
          requests: seen,
          frames: await Promise.all(
            page.frames().map(async (f) => ({
              origin: new URL(f.url()).origin,
              text: (
                await f
                  .locator("body")
                  .innerText()
                  .catch(() => "")
              ).slice(0, 300),
            })),
          ),
        },
        null,
        2,
      ),
    );
    await page.close();
    if (assetId) {
      await sdk.assets.delete(assetId);
      await expect
        .poll(
          async () =>
            (
              await pool.query("SELECT status FROM assets WHERE id=$1", [
                assetId,
              ])
            ).rows[0]?.status,
          { timeout: 60000 },
        )
        .toBe("deleted");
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
