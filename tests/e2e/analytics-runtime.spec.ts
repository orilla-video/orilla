import { test, expect, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";
import { Orilla } from "../../packages/sdk/src/index.js";
import type { Playback } from "../../packages/player/src/VideoPlayer.js";

const tenant = randomUUID(),
  tokenId = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  bearer = randomBytes(24).toString("hex");
const sdk = new Orilla({
  baseURL: config.publicUrl,
  tokenId,
  tokenSecret: secret,
});
let dir: string,
  assetId: string | undefined,
  publicId: string,
  origin: string,
  descriptor: Playback;
const server = createServer(async (req, res) => {
  const path = new URL(req.url!, "http://localhost").pathname;
  if (path === "/") {
    res.setHeader("Content-Type", "text/html");
    return res.end(
      '<!doctype html><html lang="en"><title>Analytics runtime</title><orilla-player></orilla-player><script type="module" src="/orilla-player.js"></script></html>',
    );
  }
  if (!/^\/[\w.-]+\.js$/.test(path)) {
    res.statusCode = 404;
    return res.end();
  }
  try {
    res.setHeader("Content-Type", "text/javascript");
    res.end(await readFile(join("dist/player/element", path.slice(1))));
  } catch {
    res.statusCode = 404;
    res.end();
  }
});
const views = async (videoId: string) =>
  (
    await pool.query(
      "SELECT sdk_view_id,projection FROM data_views WHERE tenant_id=$1 AND projection#>>'{attributes,video_id}'=$2 ORDER BY first_event_at,id",
      [tenant, videoId],
    )
  ).rows;
async function play(page: Page) {
  const video = page.locator("video");
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(3);
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    await v.play();
  });
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0.7);
  return video;
}

test.beforeAll(async ({ request }) => {
  test.setTimeout(120000);
  dir = await mkdtemp(join(tmpdir(), "analytics-runtime-"));
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Analytics runtime browser')",
    [tenant],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(bearer).digest("hex"),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      tokenId,
      hashSecret(secret),
      tenant,
      ["video:read", "video:write", "data:read", "data:write"],
    ],
  );
  await sdk.data.collectionKeys.create({ name: "Runtime browser" });
  const file = join(dir, "video.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=24",
    "-t",
    "12",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "1",
    file,
  ]);
  const upload = await sdk.uploads.create({
    cors_origin: "*",
    new_asset_settings: {
      playback_policies: ["public"],
      meta: { title: "Analítica runtime" },
    },
  });
  expect(
    (
      await request.put(upload.url!, {
        data: await readFile(file),
        headers: { "content-type": "application/octet-stream" },
      })
    ).status(),
  ).toBe(200);
  assetId = (await sdk.uploads.retrieve(upload.id)).asset_id!;
  await expect
    .poll(async () => (await sdk.assets.retrieve(assetId!)).status, {
      timeout: 90000,
    })
    .toBe("ready");
  publicId = (await sdk.assets.retrieve(assetId)).playback_ids![0].id;
  descriptor = await (
    await request.get(config.publicUrl + "/playback/" + publicId)
  ).json();
  expect(descriptor.analytics?.videoId).toBe(assetId);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (assetId) {
    await sdk.assets.delete(assetId).catch(() => {});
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
    await deletePrefix("assets/" + assetId + "/");
    for (const table of ["job_outbox", "asset_events"])
      await pool.query(`DELETE FROM ${table} WHERE asset_id=$1`, [assetId]);
    await pool.query("DELETE FROM uploads WHERE asset_id=$1", [assetId]);
    await pool.query("DELETE FROM assets WHERE id=$1", [assetId]);
  }
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("packaged HTML supports analytics opt-out, reconnect and iframe collection while library preview stays excluded", async ({
  page,
}) => {
  test.setTimeout(90000);
  page.setDefaultTimeout(10000);
  const external: string[] = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (
      req.method() === "POST" &&
      url.port !== "4321" &&
      !(
        url.origin === "http://127.0.0.1:5178" &&
        url.pathname.startsWith("/v1/")
      )
    )
      external.push(url.origin + url.pathname);
  });
  await page.goto(origin);
  await page.evaluate(() => customElements.whenDefined("orilla-player"));
  const htmlDescriptor = {
    ...descriptor,
    analytics: { ...descriptor.analytics!, videoId: "html-optout" },
  };
  await page.evaluate((value) => {
    const el = document.querySelector("orilla-player")!;
    el.setAttribute("analytics-disabled", "");
    el.descriptor = value;
  }, htmlDescriptor);
  await play(page);
  await page.waitForTimeout(1000);
  expect(await views("html-optout")).toHaveLength(0);
  await page.evaluate(() => {
    const el = document.querySelector("orilla-player")!;
    el.pause();
    el.removeAttribute("analytics-disabled");
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await play(page);
  await expect.poll(async () => (await views("html-optout")).length).toBe(1);
  await page.evaluate(() => {
    const el = document.querySelector("orilla-player")!;
    el.remove();
    (window as unknown as { detached: HTMLElement }).detached = el;
  });
  await expect
    .poll(async () => (await views("html-optout"))[0]?.projection.endedAt)
    .toBeGreaterThan(0);
  await page.evaluate(() =>
    document.body.append(
      (window as unknown as { detached: HTMLElement }).detached,
    ),
  );
  await play(page);
  await expect.poll(async () => (await views("html-optout")).length).toBe(2);
  await page.goto(origin);
  await page.evaluate(
    (url) => {
      const frame = document.createElement("iframe");
      frame.id = "analytics-frame";
      frame.src = url;
      frame.allow = "autoplay";
      document.body.append(frame);
    },
    config.publicUrl + "/embed/" + publicId + "?muted=true",
  );
  const video = page.frameLocator("#analytics-frame").locator("video");
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(3);
  await video.evaluate((v: HTMLVideoElement) => v.play());
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0.7);
  await expect.poll(async () => (await views(assetId!)).length).toBe(1);
  await page.goto("/");
  await page
    .getByRole("button", { name: "Sign in with an API key", exact: true })
    .click();
  await page.getByLabel("API key", { exact: true }).fill(bearer);
  await page.getByRole("button", { name: "Open library", exact: true }).click();
  await page.getByRole("button", { name: /Analítica runtime/ }).click();
  await play(page);
  await page.waitForTimeout(1000);
  expect(await views(assetId!)).toHaveLength(1);
  expect(external).toEqual([]);
  await page.goto("about:blank");
});

async function reactPlayer(page: Page, videoId: string) {
  await page.goto(
    "/@fs" + process.cwd() + "/tests/e2e/fixtures/player-react.html?strict",
  );
  await page.waitForFunction(() => Boolean(window.playerHarness));
  await page.evaluate((value) => window.playerHarness.setDescriptor(value), {
    ...descriptor,
    analytics: { ...descriptor.analytics!, videoId },
  });
}

test("Do Not Track, React opt-out and an unavailable collector preserve decoded playback", async ({
  page,
}) => {
  test.setTimeout(45000);
  page.setDefaultTimeout(10000);
  const posts: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST") posts.push(new URL(req.url()).origin);
  });
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "doNotTrack", {
      get: () => sessionStorage.getItem("fixture-dnt") ?? "1",
      configurable: true,
    }),
  );
  await reactPlayer(page, "privacy-dnt");
  await play(page);
  expect(await views("privacy-dnt")).toHaveLength(0);
  expect(posts).toEqual([]);
  await page.evaluate(() => sessionStorage.setItem("fixture-dnt", "0"));
  await page.goto(
    "/@fs" + process.cwd() + "/tests/e2e/fixtures/player-react.html?strict",
  );
  await page.waitForFunction(() => Boolean(window.playerHarness));
  await page.evaluate(
    (value) => {
      window.playerHarness.setAnalyticsEnabled(false);
      window.playerHarness.setDescriptor(value);
    },
    {
      ...descriptor,
      analytics: { ...descriptor.analytics!, videoId: "privacy-optout" },
    },
  );
  await play(page);
  expect(await views("privacy-optout")).toHaveLength(0);
  expect(posts).toEqual([]);
  await page.route("http://localhost:4321/", (route) =>
    route.fulfill({ status: 503, body: "Collector unavailable" }),
  );
  await reactPlayer(page, "privacy-unavailable");
  await play(page);
  expect(await views("privacy-unavailable")).toHaveLength(0);
  expect(posts.length).toBeGreaterThan(0);
  expect(posts.every((origin) => origin === "http://localhost:4321")).toBe(
    true,
  );
  expect(await page.context().cookies()).toEqual([]);
  await page.goto("about:blank");
});

test("StrictMode mounts one logical view and destruction leaves no orphan or detached-node events", async ({
  page,
}) => {
  test.setTimeout(45000);
  page.setDefaultTimeout(10000);
  const tag = "lifecycle-strict";
  try {
    await reactPlayer(page, tag);
    const video = await play(page);
    await expect.poll(async () => (await views(tag)).length).toBe(1);
    const old = await video.elementHandle();
    await page.evaluate(() => window.playerHarness.setMounted(false));
    await expect(page.locator("video")).toHaveCount(0);
    await expect
      .poll(async () => (await views(tag))[0]?.projection.endedAt)
      .toBeGreaterThan(0);
    const eventCount = async () =>
      Number(
        (
          await pool.query(
            "SELECT COUNT(*)::int AS n FROM data_events e JOIN data_views v ON v.id=e.view_id WHERE v.tenant_id=$1 AND v.sdk_view_id=$2",
            [tenant, (await views(tag))[0].sdk_view_id],
          )
        ).rows[0].n,
      );
    const before = await eventCount();
    await old!.evaluate((v: HTMLVideoElement) => {
      v.dispatchEvent(new Event("playing"));
      v.dispatchEvent(new Event("error"));
    });
    await page.waitForTimeout(11000);
    expect(await eventCount()).toBe(before);
    expect(await views(tag)).toHaveLength(1);
    expect((await views(tag))[0].projection.hasFatalError).toBe(false);
  } finally {
    await page.goto("about:blank");
  }
});

test("slow initial SDK loading completes before media mounts and preserves actual first-second timing", async ({
  page,
}) => {
  test.setTimeout(45000);
  page.setDefaultTimeout(10000);
  let release!: () => void,
    entered = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/*mux-embed*.js*", async (route) => {
    entered = true;
    await gate;
    await route.continue().catch(() => {});
  });
  const tag = "lifecycle-initial-load";
  try {
    await page.goto(
      "/@fs" + process.cwd() + "/tests/e2e/fixtures/player-react.html?strict",
      { waitUntil: "commit" },
    );
    await expect.poll(() => entered).toBe(true);
    expect(await page.evaluate(() => Boolean(window.playerHarness))).toBe(
      false,
    );
    await expect(page.locator("video")).toHaveCount(0);
    await page.waitForTimeout(1500);
    release();
    await page.waitForFunction(() => Boolean(window.playerHarness));
    await page.evaluate((value) => window.playerHarness.setDescriptor(value), {
      ...descriptor,
      analytics: { ...descriptor.analytics!, videoId: tag },
    });
    const video = await play(page);
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    const elapsed = await video.evaluate(
      (v: HTMLVideoElement) => v.currentTime * 1000,
    );
    await expect
      .poll(async () => (await views(tag))[0]?.projection.playingTimeMs, {
        timeout: 15000,
      })
      .toBeGreaterThan(500);
    const projected = (await views(tag))[0].projection;
    expect(projected.playingTimeMs).toBeLessThan(elapsed + 400);
    expect(await views(tag)).toHaveLength(1);
  } finally {
    release();
    await page.goto("about:blank");
  }
});

test("an analyticsDisabled property assigned before HTML registration still disables collection when changed later", async ({
  page,
}) => {
  test.setTimeout(45000);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(origin + "/orilla-player.js", async (route) => {
    await gate;
    await route.continue().catch(() => {});
  });
  try {
    await page.goto(origin, { waitUntil: "commit" });
    await page.locator("orilla-player").waitFor({ state: "attached" });
    await page.evaluate(
      (value) => {
        const el = document.querySelector("orilla-player")!;
        el.analyticsDisabled = false;
        el.descriptor = value;
      },
      {
        ...descriptor,
        analytics: {
          ...descriptor.analytics!,
          videoId: "html-property-upgrade",
        },
      },
    );
    release();
    await page.evaluate(() => customElements.whenDefined("orilla-player"));
    await play(page);
    await expect
      .poll(async () => (await views("html-property-upgrade")).length)
      .toBe(1);
    await page.evaluate(() => {
      document.querySelector("orilla-player")!.analyticsDisabled = true;
    });
    await expect
      .poll(
        async () =>
          (await views("html-property-upgrade"))[0]?.projection.endedAt,
      )
      .toBeGreaterThan(0);
    expect(
      await page.locator("video").evaluate((v: HTMLVideoElement) => v.paused),
    ).toBe(false);
  } finally {
    release();
    await page.goto("about:blank");
  }
});

test("adapter-only fatal errors reach HTML and React callbacks and expiration recovery with analytics disabled", async ({
  page,
}) => {
  test.setTimeout(45000);
  const bad = { ...descriptor, url: config.publicUrl + "/stream/missing.m3u8" };
  await page.goto(origin);
  await page.evaluate(() => customElements.whenDefined("orilla-player"));
  await page.evaluate((value) => {
    const el = document.querySelector("orilla-player")!;
    el.analyticsDisabled = true;
    (window as unknown as { htmlErrors: number }).htmlErrors = 0;
    el.addEventListener("error", () => {
      (window as unknown as { htmlErrors: number }).htmlErrors++;
    });
    el.descriptor = value;
  }, bad);
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { htmlErrors: number }).htmlErrors,
      ),
    )
    .toBe(1);
  await expect(
    page.getByRole("status").filter({ hasText: "Could not play" }),
  ).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.goto(
    "/@fs" + process.cwd() + "/tests/e2e/fixtures/player-react.html",
  );
  await page.waitForFunction(() => Boolean(window.playerHarness));
  await page.evaluate(
    (value) => {
      window.playerHarness.setAnalyticsEnabled(false);
      window.playerHarness.setDescriptor(value);
    },
    { ...bad, expiresAt: new Date(Date.now() + 5000).toISOString() },
  );
  await expect
    .poll(() => page.evaluate(() => window.playerHarness.playbackErrors))
    .toBe(1);
  await expect
    .poll(() => page.evaluate(() => window.playerHarness.renewRequested))
    .toBe(true);
  await page
    .locator("video")
    .evaluate((v: HTMLVideoElement) => v.dispatchEvent(new Event("error")));
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(await page.evaluate(() => window.playerHarness.playbackErrors)).toBe(
    1,
  );
  await page.evaluate(
    (value) => {
      window.playerHarness.setDescriptor(value);
      window.playerHarness.resolveRenew(true);
    },
    { ...descriptor, expiresAt: new Date(Date.now() + 3600000).toISOString() },
  );
  await play(page);
  await expect(page.locator(".player-error")).toHaveCount(0);
  await page.goto("about:blank");
});

test("renewal while the original first segment is blocked still records the first decoded frame as one view", async ({
  page,
}) => {
  test.setTimeout(45000);
  let release!: () => void,
    held = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/stream/**/*.m4s*", async (route) => {
    if (!held) {
      held = true;
      await gate;
    }
    await route.continue().catch(() => {});
  });
  const tag = "startup-renewal";
  try {
    await page.goto(
      "/@fs" + process.cwd() + "/tests/e2e/fixtures/player-react.html",
    );
    await page.waitForFunction(() => Boolean(window.playerHarness));
    const initial = {
      ...descriptor,
      expiresAt: new Date(Date.now() + 5000).toISOString(),
      analytics: { ...descriptor.analytics!, videoId: tag },
    };
    await page.evaluate(
      (value) => window.playerHarness.setDescriptor(value),
      initial,
    );
    await page.locator("video").waitFor({ state: "attached" });
    await page.locator("video").evaluate((v: HTMLVideoElement) => {
      v.muted = true;
      void v.play().catch(() => {});
    });
    await expect.poll(() => held).toBe(true);
    await expect
      .poll(() => page.evaluate(() => window.playerHarness.renewRequested))
      .toBe(true);
    expect(
      await page
        .locator("video")
        .evaluate((v: HTMLVideoElement) => v.videoWidth),
    ).toBe(0);
    await page.evaluate(
      (value) => {
        window.playerHarness.setDescriptor(value);
        window.playerHarness.resolveRenew(true);
      },
      {
        ...initial,
        url: descriptor.url + "?rendition_order=desc",
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      },
    );
    await play(page);
    await expect
      .poll(async () => (await views(tag))[0]?.projection.firstFrame, {
        timeout: 15000,
      })
      .toBe(true);
    expect(await views(tag)).toHaveLength(1);
  } finally {
    release();
    await page.goto("about:blank");
  }
});
