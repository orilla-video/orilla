import {
  openLibraryAsset,
  returnToLibrary,
} from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { readFile, mkdir } from "node:fs/promises";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
test("real browser upload, encoding, private HLS playback and deletion", async ({
  page,
  request,
}) => {
  await mkdir(".local", { recursive: true, mode: 0o700 });
  const sourceFile =
    process.env.VIDEO_TEST_FILE ?? ".local/browser-fixture.mp4";
  if (!process.env.VIDEO_TEST_FILE)
    await runMediaProcess("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1280x720:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=48000",
      "-t",
      "14",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "2",
      "-c:a",
      "aac",
      sourceFile,
    ]);
  const workspace = JSON.parse(
    await readFile(".local/current-workspace.json", "utf8"),
  );
  const key = (await readFile(workspace.keyFile, "utf8")).trim();
  const title = `Test real ${Date.now()}`;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(process.env.VIDEO_TEST_ORIGIN ?? "/");
  await page.getByRole("button", { name: "Sign in with an API key" }).click();
  await page.getByLabel("API key", { exact: true }).fill(key);
  await page.getByRole("button", { name: "Open library" }).click();
  await expect(
    page.getByRole("heading", { name: "Video library" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Upload video", exact: true }).click();
  await page.getByLabel("Video title").fill(title);
  await page.locator("input[type=file]").first().setInputFiles(sourceFile);
  await expect(page.locator("h1#detail-title")).toHaveText(title, {
    timeout: 45000,
  });
  await returnToLibrary(page);
  await expect(
    page.getByRole("status").filter({ hasText: "Upload received." }),
  ).toBeVisible({ timeout: 45000 });
  let asset: { id: string; status: string; variants: unknown[] } | undefined;
  await expect
    .poll(
      async () => {
        const response = await request.get("http://127.0.0.1:4321/v1/assets", {
          headers: { Authorization: `Bearer ${key}` },
        });
        const list = await response.json();
        asset = list.data.find((a: { title: string }) => a.title === title);
        return asset?.status;
      },
      { timeout: 90000, intervals: [1000, 2000] },
    )
    .toBe("ready");
  expect(asset!.variants.length).toBeGreaterThan(1);
  const descriptorResponse = await request.post(
    `http://127.0.0.1:4321/v1/assets/${asset!.id}/playback`,
    { headers: { Authorization: `Bearer ${key}` } },
  );
  expect(descriptorResponse.status()).toBe(200);
  const descriptor = await descriptorResponse.json();
  expect((await request.get(descriptor.url.split("?")[0])).status()).toBe(401);
  const master = await request.get(descriptor.url);
  expect(master.status()).toBe(200);
  const childUrl = (await master.text())
    .split("\n")
    .find((line) => line.startsWith("http"))!;
  expect((await request.get(childUrl.split("?")[0])).status()).toBe(401);
  const child = await request.get(childUrl);
  expect(child.status()).toBe(200);
  const initUrl = /URI="([^"]+)"/.exec(await child.text())![1];
  expect((await request.head(initUrl)).status()).toBe(200);
  const bytes = await request.get(initUrl, {
    headers: { Range: "bytes=0-31" },
  });
  expect(bytes.status()).toBe(206);
  expect((await bytes.body()).length).toBe(32);
  expect(
    (
      await request.get(initUrl, { headers: { Range: "bytes=999999999-" } })
    ).status(),
  ).toBe(416);
  await openLibraryAsset(page, new RegExp(title));
  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState), {
      timeout: 20000,
    })
    .toBeGreaterThanOrEqual(2);
  await video.evaluate((el: HTMLVideoElement) => {
    el.muted = true;
    return el.play();
  });
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime), {
      timeout: 15000,
    })
    .toBeGreaterThan(1);
  await page.screenshot({ path: ".local/real-playback.png", fullPage: true });
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(
      () => JSON.stringify(localStorage) + JSON.stringify(sessionStorage),
    ),
  ).not.toContain(key);
  if (process.env.REA_CAPTURE === "1") {
    console.log(
      "REA observation window armed: browser is playing the owned local application.",
    );
    await page.waitForTimeout(45000);
  }
  await page.getByRole("button", { name: "Delete video", exact: true }).click();
  await page.getByRole("button", { name: "Delete video", exact: true }).click();
  await expect
    .poll(
      async () => {
        const response = await request.get(
          `http://127.0.0.1:4321/v1/assets/${asset!.id}`,
          { headers: { Authorization: `Bearer ${key}` } },
        );
        return (await response.json()).status;
      },
      { timeout: 30000 },
    )
    .toBe("deleted");
  expect((await request.get(descriptor.url)).status()).toBe(404);
});
