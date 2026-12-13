import { test, expect, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let directory: string;
test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "orilla-chapters-keyboard-"));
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
  await page.route("**/__chapter_keyboard/**", async (route) => {
    const file = new URL(route.request().url()).pathname.split("/").pop()!;
    if (file === "chapters.vtt")
      return route.fulfill({
        contentType: "text/vtt",
        body: "WEBVTT\n\n00:00.000 --> 00:04.000\nOpening\n\n00:04.000 --> 00:08.000\nMiddle\n\n00:08.000 --> 00:12.000\nClosing\n",
      });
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
  await page.evaluate(() =>
    window.playerHarness.setDescriptor({
      playbackId: "chapter-keyboard-fixture",
      url: location.origin + "/__chapter_keyboard/index.m3u8",
      textTracks: [
        {
          id: "chapters",
          name: "Chapters",
          language_code: "en",
          text_type: "chapters",
          url: location.origin + "/__chapter_keyboard/chapters.vtt",
        },
      ],
    }),
  );
  await expect
    .poll(() =>
      page
        .locator("video")
        .evaluate((video: HTMLVideoElement) => video.readyState),
    )
    .toBeGreaterThanOrEqual(2);
  await expect(
    page
      .getByRole("combobox", { name: "Go to chapter", includeHidden: true })
      .locator("option"),
  ).toHaveCount(4);
  const summary = page.locator(".orilla-chapters summary");
  await summary.click();
  await expect(page.locator(".orilla-chapters")).toHaveAttribute("open", "");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("combobox", { name: "Go to chapter" }),
  ).toBeFocused();
}

for (const viewport of [
  { label: "desktop", width: 1440, height: 900 },
  { label: "mobile", width: 390, height: 844 },
]) {
  test(`native chapter trigger handles Space and Enter at ${viewport.label} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openPlayer(page);
    const summary = page.locator(".orilla-chapters summary");
    await summary.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".orilla-chapters")).not.toHaveAttribute(
      "open",
      "",
    );
    await page.keyboard.press("Space");
    await expect(page.locator(".orilla-chapters")).toHaveAttribute("open", "");
    await expect
      .poll(() =>
        page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.paused),
      )
      .toBe(true);
  });
  test(`chapter selection advances past the first cue with keyboard at ${viewport.label} width`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    await openPlayer(page);
    const select = page.getByRole("combobox", { name: "Go to chapter" });
    await page.keyboard.press("ArrowDown");
    await expect(select).toHaveValue("0");
    await page.keyboard.press("ArrowDown");
    await expect(select).toHaveValue("1");
    await expect
      .poll(() =>
        page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.currentTime),
      )
      .toBeCloseTo(4, 1);
    await page.keyboard.press("ArrowDown");
    await expect(select).toHaveValue("2");
    await expect
      .poll(() =>
        page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.currentTime),
      )
      .toBeCloseTo(8, 1);
    await page.keyboard.press("Home");
    await expect(select).toHaveValue("");
    await expect
      .poll(() =>
        page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.currentTime),
      )
      .toBeCloseTo(8, 1);
    expect(
      await page.locator("video").evaluate((video: HTMLVideoElement) => ({
        paused: video.paused,
        volume: video.volume,
      })),
    ).toEqual({ paused: true, volume: 1 });
    expect(await page.evaluate(() => window.playerHarness.submissions)).toBe(0);
    const captureDirectory = testInfo.project.name
      ? `.local/player-engine-compat/${testInfo.project.name}`
      : ".local/player-chapters-keyboard";
    await mkdir(captureDirectory, { recursive: true });
    await page.screenshot({
      path: `${captureDirectory}/${viewport.label}.png`,
    });
  });
  test(`Escape dismisses chapters and restores trigger focus at ${viewport.label} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openPlayer(page);
    await page.keyboard.press("Escape");
    await expect(page.locator(".orilla-chapters")).not.toHaveAttribute(
      "open",
      "",
    );
    await expect(page.locator(".orilla-chapters summary")).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.locator(".orilla-chapters")).toHaveAttribute("open", "");
    expect(await page.evaluate(() => window.playerHarness.submissions)).toBe(0);
  });
}

test("chapter pointer activation preserves paused and playing intent", async ({
  page,
}) => {
  await openPlayer(page);
  const video = page.locator("video");
  const summary = page.locator(".orilla-chapters summary");
  // The skin delays a surface tap by 200ms to distinguish it from a double tap.
  // Observe beyond that window so a delayed accidental toggle cannot pass.
  await page.waitForTimeout(350);
  expect(
    await video.evaluate((element: HTMLVideoElement) => element.paused),
  ).toBe(true);
  await summary.click();
  await expect(page.locator(".orilla-chapters")).not.toHaveAttribute(
    "open",
    "",
  );
  await page.waitForTimeout(350);
  expect(
    await video.evaluate((element: HTMLVideoElement) => element.paused),
  ).toBe(true);
  await video.evaluate((element: HTMLVideoElement) => {
    element.muted = true;
  });
  await video.focus();
  await page.keyboard.press("k");
  await expect
    .poll(() =>
      video.evaluate((element: HTMLVideoElement) => element.currentTime),
    )
    .toBeGreaterThan(0.3);
  await summary.click();
  await expect(page.locator(".orilla-chapters")).toHaveAttribute("open", "");
  await page.waitForTimeout(350);
  expect(
    await video.evaluate((element: HTMLVideoElement) => element.paused),
  ).toBe(false);
  expect(await page.evaluate(() => window.playerHarness.submissions)).toBe(0);
});
