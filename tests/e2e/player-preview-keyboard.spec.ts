import { test, expect, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let directory: string;
test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "orilla-preview-keyboard-"));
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
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-i",
    join(directory, "index.m3u8"),
    "-frames:v",
    "1",
    "-threads",
    "1",
    join(directory, "poster.png"),
  ]);
});
test.afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function openPlayer(page: Page, kind: "poster" | "storyboard") {
  let requests = 0;
  let finish: (success: boolean) => void = () => {};
  await page.route("**/__preview_keyboard/**", async (route) => {
    const file = new URL(route.request().url()).pathname.split("/").pop()!;
    if (file === "poster.png" || file === "storyboard.vtt") {
      requests++;
      const success =
        requests > 1 &&
        (await new Promise<boolean>((resolve) => {
          finish = resolve;
        }));
      return route.fulfill(
        success
          ? {
              contentType: file === "poster.png" ? "image/png" : "text/vtt",
              body:
                file === "poster.png"
                  ? await readFile(join(directory, file))
                  : "WEBVTT\n\n",
            }
          : { status: 403, body: "" },
      );
    }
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
  await page.evaluate(
    (previewKind) =>
      window.playerHarness.setDescriptor({
        playbackId: "preview-keyboard-fixture",
        url: location.origin + "/__preview_keyboard/index.m3u8",
        ...(previewKind === "poster"
          ? { posterUrl: location.origin + "/__preview_keyboard/poster.png" }
          : {
              storyboardUrl:
                location.origin + "/__preview_keyboard/storyboard.json",
            }),
      }),
    kind,
  );
  await expect
    .poll(() =>
      page
        .locator("video")
        .evaluate((video: HTMLVideoElement) => video.readyState),
    )
    .toBeGreaterThanOrEqual(2);
  await expect(
    page.getByRole("button", { name: "Retry images" }),
  ).toBeVisible();
  return {
    finish: (success: boolean) => finish(success),
    requests: () => requests,
  };
}

for (const kind of ["poster", "storyboard"] as const) {
  for (const viewport of [
    { label: "desktop", width: 1440, height: 900 },
    { label: "narrow", width: 390, height: 844 },
  ]) {
    test(`${kind} retry keeps keyboard focus through failure and success at ${viewport.label} width`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(viewport);
      const image = await openPlayer(page, kind);
      const retry = page.getByRole("button", { name: "Retry images" });
      await retry.focus();
      await page.keyboard.press("Enter");
      await expect.poll(image.requests).toBe(2);
      // Removing a focused retry button while fetching used to send focus to body.
      await expect(retry).toBeFocused();
      await expect(retry).toHaveAttribute("aria-disabled", "true");
      if (kind === "poster" && !testInfo.project.name) {
        await mkdir(".local/player-preview-keyboard", { recursive: true });
        await page.screenshot({
          path: `.local/player-preview-keyboard/${viewport.label}-loading.png`,
        });
      }
      await page.keyboard.press("Space");
      await page.keyboard.press("Enter");
      image.finish(false);
      await expect(retry).not.toHaveAttribute("aria-disabled", "true");
      await expect(retry).toBeFocused();
      expect(image.requests()).toBe(2);
      await page.keyboard.press("Enter");
      await expect.poll(image.requests).toBe(3);
      image.finish(true);
      await expect(retry).toHaveCount(0);
      await expect(page.locator("video")).toBeFocused();
      expect(await page.evaluate(() => window.playerHarness.submissions)).toBe(
        0,
      );
      expect(
        await page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.paused),
      ).toBe(true);
    });
    test(`successful ${kind} retry respects focus moved elsewhere at ${viewport.label} width`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const image = await openPlayer(page, kind);
      await page.getByRole("button", { name: "Retry images" }).focus();
      await page.keyboard.press("Enter");
      await expect.poll(image.requests).toBe(2);
      const settings = page.getByRole("button", {
        name: "Settings",
        exact: true,
      });
      await settings.focus();
      image.finish(true);
      await expect(
        page.getByRole("button", { name: "Retry images" }),
      ).toHaveCount(0);
      await expect(settings).toBeFocused();
    });
  }
}
