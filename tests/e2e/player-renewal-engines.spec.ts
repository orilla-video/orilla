import { test, expect, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choose, selected } from "./fixtures/player-controls.js";

interface MediaSample {
  time: number;
  rate: number;
  volume: number;
  muted: boolean;
  paused: boolean;
  delay: number;
}
declare global {
  interface Window {
    renewalMetadata: MediaSample[];
  }
}

let directory: string;
test.setTimeout(30000);
test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "orilla-renewal-engines-"));
  for (const [name, width, height] of [
    ["low", 160, 90],
    ["high", 320, 180],
  ] as const) {
    const folder = join(directory, name);
    await mkdir(folder);
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x173b3c:size=${width}x${height}:rate=10`,
      "-t",
      "16",
      "-an",
      "-c:v",
      "libx264",
      "-profile:v",
      "baseline",
      "-level:v",
      "3.0",
      "-threads",
      "1",
      "-g",
      "20",
      "-hls_time",
      "2",
      "-hls_list_size",
      "0",
      "-hls_segment_filename",
      join(folder, "%02d.ts"),
      join(folder, "index.m3u8"),
    ]);
  }
  await writeFile(
    join(directory, "master.m3u8"),
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=160x90,CODECS="avc1.42c01e"\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,CODECS="avc1.42c01e"\nhigh/index.m3u8\n',
  );
});
test.afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function fixture(page: Page) {
  const errors: string[] = [];
  const masters = new Set<string>();
  page.on("pageerror", (error) => errors.push(error.message));
  let slowSeen = false;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/__renewal_engines/**", async (route) => {
    const url = new URL(route.request().url());
    const file = url.pathname.replace("/__renewal_engines/", "");
    if (file === "missing.mp4") return route.fulfill({ status: 404, body: "" });
    if (file === "master.m3u8")
      masters.add(url.searchParams.get("revision") ?? "");
    if (
      file !== "master.m3u8" &&
      !/^(low|high)\/(index\.m3u8|\d{2}\.ts)$/.test(file)
    )
      return route.abort();
    if (url.searchParams.get("revision") === "slow") {
      slowSeen = true;
      await gate;
    }
    await route
      .fulfill({
        contentType: file.endsWith(".m3u8")
          ? "application/vnd.apple.mpegurl"
          : "video/mp2t",
        body: await readFile(join(directory, file)),
      })
      .catch(() => {}); // Replacing the source cancels the deliberately delayed request.
  });
  await page.goto(`/@fs${process.cwd()}/tests/e2e/fixtures/player-react.html`);
  await page.waitForFunction(() => Boolean(window.playerHarness));
  const descriptor = {
    playbackId: "renewal-engine-fixture",
    url: new URL("/__renewal_engines/master.m3u8?revision=initial", page.url())
      .href,
    expiresAt: new Date(Date.now() + 300000).toISOString(),
  };
  await page.evaluate((d) => {
    window.renewalMetadata = [];
    document.addEventListener(
      "loadedmetadata",
      (event) => {
        const video = event.target;
        if (!(video instanceof HTMLVideoElement)) return;
        const started = performance.now();
        // Read after React's metadata handler restores state, before playback can
        // hide a reset to zero by catching up to the saved position.
        requestAnimationFrame(() => {
          if (video !== document.querySelector("video")) return;
          window.renewalMetadata.push({
            time: video.currentTime,
            rate: video.playbackRate,
            volume: video.volume,
            muted: video.muted,
            paused: video.paused,
            delay: performance.now() - started,
          });
        });
      },
      true,
    );
    window.playerHarness.setAnalyticsEnabled(false);
    window.playerHarness.setDescriptor(d);
  }, descriptor);
  await expect
    .poll(() =>
      page.locator("video").evaluate((v: HTMLVideoElement) => v.readyState),
    )
    .toBeGreaterThanOrEqual(2);
  await expect
    .poll(() => page.evaluate(() => window.renewalMetadata.length))
    .toBe(1);
  return { descriptor, errors, masters, slowSeen: () => slowSeen, release };
}

async function position(page: Page, playing: boolean) {
  await choose(page, "Quality", "90p");
  await page.locator("video").evaluate(async (v: HTMLVideoElement) => {
    v.pause();
    v.volume = 0.35;
    v.playbackRate = 1.5;
    const seek = new Promise<void>((resolve) =>
      v.addEventListener("seeked", () => resolve(), { once: true }),
    );
    v.currentTime = 4;
    await seek;
  });
  if (playing)
    await page.locator("video").evaluate((v: HTMLVideoElement) => v.play());
  await page.getByRole("button", { name: "Mute", exact: true }).click();
  await expect
    .poll(() =>
      page.locator("video").evaluate((v: HTMLVideoElement) => v.muted),
    )
    .toBe(true);
}

async function checkpoint(page: Page) {
  return page.locator("video").evaluate((v: HTMLVideoElement) => ({
    time: v.currentTime,
    metadata: window.renewalMetadata.length,
  }));
}

async function restoredMetadata(
  page: Page,
  f: Awaited<ReturnType<typeof fixture>>,
  revision: string,
  before: Awaited<ReturnType<typeof checkpoint>>,
) {
  await expect.poll(() => f.masters.has(revision)).toBe(true);
  await expect
    .poll(() => page.evaluate(() => window.renewalMetadata.length))
    .toBeGreaterThan(before.metadata);
  const sample = await page.evaluate(
    (index) => window.renewalMetadata[index],
    before.metadata,
  );
  expect(sample.delay).toBeLessThan(1000);
  expect(Math.abs(sample.time - before.time)).toBeLessThan(0.5);
  expect(sample.rate).toBe(1.5);
  expect(sample.volume).toBeCloseTo(0.35, 5);
  expect(sample.muted).toBe(true);
}

for (const playing of [false, true]) {
  test(`renewal preserves ${playing ? "playing" : "paused"} time, rate, volume and manual quality`, async ({
    page,
  }) => {
    const f = await fixture(page);
    await position(page, playing);
    if (playing) {
      await page.locator("video").evaluate((v) => {
        v.dataset.lifecycle = "same-source";
      });
      await page.evaluate(
        (d) =>
          window.playerHarness.setDescriptor({
            ...d,
            expiresAt: new Date(Date.now() + 16000).toISOString(),
          }),
        f.descriptor,
      );
      await expect
        .poll(() => page.evaluate(() => window.playerHarness.renewRequested))
        .toBe(true);
      await expect(page.locator("video")).toHaveAttribute(
        "data-lifecycle",
        "same-source",
      );
    }
    const before = await checkpoint(page);
    await page.evaluate(
      ({ d, playing }) => {
        window.playerHarness.setDescriptor({
          ...d,
          url: d.url.replace("initial", "renewed"),
          expiresAt: new Date(Date.now() + 300000).toISOString(),
        });
        if (playing) window.playerHarness.resolveRenew(true);
      },
      { d: f.descriptor, playing },
    );
    await restoredMetadata(page, f, "renewed", before);
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.readyState),
      )
      .toBeGreaterThanOrEqual(2);
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.playbackRate),
      )
      .toBe(1.5);
    if (playing)
      await expect
        .poll(() =>
          page
            .locator("video")
            .evaluate((v: HTMLVideoElement) => v.currentTime),
        )
        .toBeGreaterThan(before.time + 0.15);
    else
      await expect
        .poll(() =>
          page
            .locator("video")
            .evaluate(
              (v: HTMLVideoElement, time) => Math.abs(v.currentTime - time),
              before.time,
            ),
        )
        .toBeLessThan(0.15);
    const restored = await page
      .locator("video")
      .evaluate((v: HTMLVideoElement) => ({
        paused: v.paused,
        volume: v.volume,
        muted: v.muted,
      }));
    expect(restored).toMatchObject({ paused: !playing, muted: true });
    // Allow native roundoff when representing the requested decimal volume.
    expect(restored.volume).toBeCloseTo(0.35, 5);
    await selected(page, "Quality", "90p");
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.videoHeight),
      )
      .toBe(90);
    expect(f.errors).toEqual([]);
    expect(await page.evaluate(() => window.playerHarness.submissions)).toBe(0);
  });
}

test("overlapping source renewals preserve the original state when a manifest is delayed", async ({
  page,
}) => {
  const f = await fixture(page);
  try {
    await position(page, true);
    const before = await checkpoint(page);
    await page.evaluate(
      (d) =>
        window.playerHarness.setDescriptor({
          ...d,
          url: d.url.replace("initial", "slow"),
        }),
      f.descriptor,
    );
    await expect.poll(f.slowSeen).toBe(true);
    await page.evaluate(
      (d) =>
        window.playerHarness.setDescriptor({
          ...d,
          url: d.url.replace("initial", "final"),
        }),
      f.descriptor,
    );
    // Do not release the obsolete response until the final source is requested.
    await expect.poll(() => f.masters.has("final")).toBe(true);
    f.release();
    await restoredMetadata(page, f, "final", before);
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime),
      )
      .toBeGreaterThan(before.time + 0.15);
    const restored = await page
      .locator("video")
      .evaluate((v: HTMLVideoElement) => ({
        paused: v.paused,
        rate: v.playbackRate,
        volume: v.volume,
      }));
    expect(restored).toMatchObject({ paused: false, rate: 1.5 });
    expect(restored.volume).toBeCloseTo(0.35, 5);
    await selected(page, "Quality", "90p");
    expect(f.errors).toEqual([]);
  } finally {
    f.release();
  }
});

test("a stale failed renewal cannot change the replacement video's lifecycle", async ({
  page,
}) => {
  const f = await fixture(page);
  await position(page, true);
  await page.evaluate(
    (d) =>
      window.playerHarness.setDescriptor({
        ...d,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      }),
    f.descriptor,
  );
  await expect
    .poll(() => page.evaluate(() => window.playerHarness.renewRequested))
    .toBe(true);
  const before = await checkpoint(page);
  await page.evaluate(
    (d) =>
      window.playerHarness.setDescriptor({
        ...d,
        playbackId: "replacement-video",
        url: d.url.replace("initial", "replacement"),
      }),
    f.descriptor,
  );
  await expect.poll(() => f.masters.has("replacement")).toBe(true);
  await expect
    .poll(() => page.evaluate(() => window.renewalMetadata.length))
    .toBeGreaterThan(before.metadata);
  await expect
    .poll(() =>
      page.locator("video").evaluate((v: HTMLVideoElement) => v.readyState),
    )
    .toBeGreaterThanOrEqual(2);
  await page.evaluate(() => window.playerHarness.resolveRenew(false));
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(
    await page.locator("video").evaluate((v: HTMLVideoElement) => ({
      time: v.currentTime,
      paused: v.paused,
    })),
  ).toEqual({ time: 0, paused: true });
  await expect(
    page.getByRole("status").filter({ hasText: /expired|renew/i }),
  ).toHaveCount(0);
  expect(f.errors).toEqual([]);
});

test("a real media failure preserves the pending renewal's terminal error", async ({
  page,
}) => {
  const f = await fixture(page);
  await position(page, true);
  await page.evaluate(
    (d) =>
      window.playerHarness.setDescriptor({
        ...d,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      }),
    f.descriptor,
  );
  await expect
    .poll(() => page.evaluate(() => window.playerHarness.renewRequested))
    .toBe(true);
  await page.locator("video").evaluate((v: HTMLVideoElement) => {
    v.src = "/__renewal_engines/missing.mp4";
    v.load();
  });
  await expect
    .poll(() =>
      page.locator("video").evaluate((v: HTMLVideoElement) => Boolean(v.error)),
    )
    .toBe(true);
  await expect
    .poll(() => page.evaluate(() => window.playerHarness.playbackErrors))
    .toBeGreaterThan(0);
  await page.evaluate(() => window.playerHarness.resolveRenew(false));
  await expect(
    page.getByRole("status").filter({ hasText: "Request a new link" }),
  ).toBeVisible();
  expect(f.errors).toEqual([]);
});
