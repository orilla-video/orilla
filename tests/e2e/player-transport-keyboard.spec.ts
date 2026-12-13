import { test, expect, type Page, type Locator } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let directory: string;
test.setTimeout(30000);
test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "orilla-transport-keyboard-"));
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x173b3c:size=160x90:rate=10",
    "-t",
    "12",
    "-an",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-g",
    "20",
    "-hls_time",
    "2",
    "-hls_list_size",
    "0",
    "-hls_segment_filename",
    join(directory, "%02d.ts"),
    join(directory, "index.m3u8"),
  ]);
});
test.afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function openPlayer(page: Page) {
  await page.route("**/__transport_keyboard/**", async (route) => {
    const file = new URL(route.request().url()).pathname.split("/").pop()!;
    if (file !== "index.m3u8" && !/^\d{2}\.ts$/.test(file))
      return route.abort();
    return route.fulfill({
      contentType: file.endsWith(".m3u8")
        ? "application/vnd.apple.mpegurl"
        : "video/mp2t",
      body: await readFile(join(directory, file)),
    });
  });
  await page.goto(`/@fs${process.cwd()}/tests/e2e/fixtures/player-react.html`);
  await page.waitForFunction(() => Boolean(window.playerHarness));
  await page.evaluate(() => {
    window.playerHarness.setAnalyticsEnabled(false);
    window.playerHarness.setDescriptor({
      playbackId: "transport-keyboard-fixture",
      url: location.origin + "/__transport_keyboard/index.m3u8",
    });
    const before = document.createElement("input");
    before.setAttribute("aria-label", "Before player");
    document.body.prepend(before);
    const after = document.createElement("button");
    after.type = "button";
    after.textContent = "After player";
    document.body.append(after);
  });
  await expect
    .poll(() =>
      page.locator("video").evaluate((v: HTMLVideoElement) => v.readyState),
    )
    .toBeGreaterThanOrEqual(2);
}
async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 20; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}
for (const viewport of [
  { label: "desktop", width: 1440, height: 900 },
  { label: "narrow", width: 390, height: 844 },
]) {
  test(`Tab reaches play, Enter and Space toggle once without submitting at ${viewport.label} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openPlayer(page);
    const video = page.locator("video");
    await tabTo(page, page.getByRole("button", { name: "Play", exact: true }));
    await page.keyboard.press("Enter");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.paused))
      .toBe(false);
    await page.keyboard.press("Space");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.paused))
      .toBe(true);
    await expect(
      page.getByRole("button", { name: "Play", exact: true }),
    ).toBeFocused();
    expect(await page.evaluate(() => window.playerHarness.submissions)).toBe(0);
  });
  test(`seek slider keyboard exposes time and keeps paused intent at ${viewport.label} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openPlayer(page);
    const seek = page.getByRole("slider", { name: /seek/i });
    await tabTo(page, seek);
    await page.keyboard.press("ArrowRight");
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime),
      )
      .toBeGreaterThan(0);
    await expect(seek).toHaveAttribute("aria-valuetext", /second|:/i);
    await page.keyboard.press("Home");
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime),
      )
      .toBe(0);
    await expect(seek).toHaveAttribute(
      "aria-valuetext",
      "0 seconds of 12 seconds",
    );
    const initialTime = await seek.getAttribute("aria-valuetext");
    await page.keyboard.press("End");
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime),
      )
      .toBeGreaterThan(10);
    const endpoint = await page
      .locator("video")
      .evaluate((v: HTMLVideoElement) => Math.floor(v.currentTime));
    await expect(seek).toHaveAttribute(
      "aria-valuetext",
      `${endpoint} seconds of 12 seconds`,
    );
    await expect(seek).not.toHaveAttribute("aria-valuetext", initialTime!);
    expect(
      await page.locator("video").evaluate((v: HTMLVideoElement) => v.paused),
    ).toBe(true);
    await expect(seek).toBeFocused();
  });
  test(`mute and status announcements follow keyboard focus at ${viewport.label} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openPlayer(page);
    const mute = page.getByRole("button", { name: "Mute", exact: true });
    await tabTo(page, mute);
    await page.keyboard.press("Space");
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.muted),
      )
      .toBe(true);
    await expect(
      page.getByRole("button", { name: "Unmute", exact: true }),
    ).toBeFocused();
    await expect(page.locator(".media-status-announcer")).toHaveText("Muted");
    await page.keyboard.press("Enter");
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.muted),
      )
      .toBe(false);
    await expect(page.locator(".media-status-announcer")).toHaveText(
      "Volume 100%",
    );
    await tabTo(
      page,
      page.getByRole("button", { name: "After player", exact: true }),
    );
    await page.keyboard.press("m");
    expect(
      await page.locator("video").evaluate((v: HTMLVideoElement) => v.muted),
    ).toBe(false);
    expect(await page.evaluate(() => window.playerHarness.submissions)).toBe(0);
  });
  test(`volume slider keyboard reaches both bounds without seeking at ${viewport.label} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openPlayer(page);
    const mute = page.getByRole("button", { name: "Mute", exact: true });
    await tabTo(page, mute);
    await page.keyboard.press("ArrowUp");
    const volume = page.getByRole("slider", { name: /volume/i });
    await expect(volume).toBeVisible();
    await tabTo(page, volume);
    await page.keyboard.press("Home");
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.volume),
      )
      .toBe(0);
    await page.keyboard.press("End");
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.volume),
      )
      .toBe(1);
    await expect(volume).toHaveAttribute("aria-valuetext", /100/);
    expect(
      await page.locator("video").evaluate((v: HTMLVideoElement) => ({
        paused: v.paused,
        time: v.currentTime,
      })),
    ).toEqual({ paused: true, time: 0 });
  });
  test(`settings keyboard submenu and Escape preserve focus at ${viewport.label} width`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    await openPlayer(page);
    const settings = page.getByRole("button", {
      name: "Settings",
      exact: true,
    });
    await tabTo(page, settings);
    await page.keyboard.press("Enter");
    await expect(settings).toHaveAttribute("aria-expanded", "true");
    const speed = page.getByRole("menuitem", { name: /speed/i });
    for (let i = 0; i < 12; i++) {
      if (await speed.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press("ArrowDown");
    }
    await expect(speed).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(
      page.getByRole("menuitemradio", { name: /1.5/ }),
    ).toBeVisible();
    const selected = page.locator(
      '[role="menuitemradio"][aria-checked="true"]',
    );
    await expect(selected).toBeFocused();
    await expect(selected).toBeInViewport({ ratio: 0.9 });
    await mkdir(".local/player-transport-keyboard", { recursive: true });
    if (!testInfo.project.name && process.env.ORILLA_KEYBOARD_CAPTURE === "1")
      await page.screenshot({
        path: `.local/player-transport-keyboard/${viewport.label}-settings.png`,
        animations: "disabled",
      });
    const faster = page.getByRole("menuitemradio", { name: /1.5/ });
    for (let i = 0; i < 12; i++) {
      if (await faster.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press("ArrowDown");
    }
    await expect(faster).toBeFocused();
    await expect(faster).toBeInViewport({ ratio: 0.9 });
    await page.keyboard.press("Enter");
    await expect
      .poll(() =>
        page.locator("video").evaluate((v: HTMLVideoElement) => v.playbackRate),
      )
      .toBe(1.5);
    await page.keyboard.press("Escape");
    await expect(speed).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(settings).toBeFocused();
    await expect(settings).toHaveAttribute("aria-expanded", "false");
    expect(
      await page.locator("video").evaluate((v: HTMLVideoElement) => v.paused),
    ).toBe(true);
    await tabTo(
      page,
      page.getByRole("button", { name: "After player", exact: true }),
    );
  });
}
