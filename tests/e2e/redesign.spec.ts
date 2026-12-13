import { test, expect, type Page } from "@playwright/test";
import { readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
test.setTimeout(20000);
let mediaDirectory: string;
test.beforeAll(async () => {
  mediaDirectory = await mkdtemp(join(tmpdir(), "orilla-redesign-"));
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    "tests/fixtures/media/flower.mp4",
    "-t",
    "5",
    "-an",
    "-c:v",
    "copy",
    "-hls_time",
    "1",
    "-hls_list_size",
    "0",
    "-hls_segment_type",
    "fmp4",
    join(mediaDirectory, "index.m3u8"),
  ]);
});
test.afterAll(async () => {
  if (mediaDirectory)
    await rm(mediaDirectory, { recursive: true, force: true });
});

// UI fixtures intentionally isolate navigation from encoding and storage.
// Media processing and authorization retain their existing integration suites.
const asset = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Movimiento al aire libre",
  filename: "movimiento.mp4",
  status: "ready",
  media_type: "video",
  generation: 1,
  source_size: "8357216",
  duration: 67,
  created_at: "2026-10-12T15:03:00Z",
  variants: [{ name: "720p", width: 1280, height: 720, bandwidth: 2000000 }],
  compat_settings: {},
  max_resolution_tier: "1080p",
  meta: {},
};
async function fixture(page: Page, role = "admin") {
  page.on("pageerror", (error) => {
    throw error;
  });
  await page.route(
    /\/dashboard\/(session|capabilities|organizations|logout)(?:\?|$|\/)/,
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/dashboard/capabilities")
        return route.fulfill({
          json: {
            mode: "standalone",
            canCreateOrganizations: true,
            canCreateEnvironments: true,
            canEditQuotas: true,
          },
        });
      if (path === "/dashboard/session")
        return route.fulfill({
          json: {
            user: {
              id: "operator",
              name: "Equipo Orilla",
              email: "operator@example.test",
            },
            csrf: "ui-fixture",
          },
        });
      if (path === "/dashboard/organizations")
        return route.fulfill({
          json: {
            data: [
              {
                id: "organization",
                name: "Estudio de demostración",
                role,
                environments: [{ id: "environment", name: "Desarrollo" }],
              },
            ],
          },
        });
      return route.fulfill({ json: { data: [] } });
    },
  );
  await page.route("**/v1/**", async (route) => {
    const { origin, pathname: path } = new URL(route.request().url());
    if (path === "/v1/assets")
      return route.fulfill({
        json: {
          data: [
            asset,
            ...[
              ["Una nueva perspectiva", "ready", 116],
              ["Conversaciones junto al mar", "ready", 2265],
              ["Bienvenida a la comunidad", "processing", null],
              ["Detrás de cada historia", "uploading", null],
            ].map(([title, status, duration], index) => ({
              ...asset,
              id: `22222222-2222-4222-8222-22222222222${index}`,
              title,
              status,
              duration,
            })),
          ],
        },
      });
    if (path.endsWith("/playback"))
      return route.fulfill({
        json: {
          playbackId: "ui-fixture",
          url: `${origin}/fixture-media/index.m3u8`,
          posterUrl: `${origin}/fixture-poster.jpg`,
          embedUrl: `${origin}/embed/ui-fixture`,
          expiresAt: "2099-01-01T00:00:00Z",
        },
      });
    return route.fulfill({ json: { data: [] } });
  });
  await page.route("**/fixture-media/*", async (route) => {
    const name = basename(new URL(route.request().url()).pathname);
    await route.fulfill({
      contentType: name.endsWith(".m3u8")
        ? "application/vnd.apple.mpegurl"
        : "video/mp4",
      body: await readFile(join(mediaDirectory, name)),
    });
  });
  await page.route("**/fixture-poster.jpg", async (route) =>
    route.fulfill({
      contentType: "image/jpeg",
      body: await readFile("tests/fixtures/media/flower-poster.jpg"),
    }),
  );
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const logo = page.locator(".brand img:visible").first();
  await expect(logo).toHaveAttribute("src", "/brand/orilla-logo-white.svg");
  await expect
    .poll(() => logo.evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  await expect(
    page.getByRole("heading", { name: "Video library" }),
  ).toBeVisible();
}

async function capture(page: Page, name: string) {
  if (process.env.CAPTURE_REDESIGN !== "1") return;
  const root = "apps/web/.impeccable/review/redesign";
  await mkdir(root, { recursive: true });
  for (const [device, width, height] of [
    ["desktop", 1440, 900],
    ["mobile", 390, 844],
    ["wide", 1920, 1080],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
      `${name} overflows ${width}px`,
    ).toBeLessThanOrEqual(width);
    await page.screenshot({
      path: `${root}/${name}-${device}.png`,
      fullPage: true,
      animations: "disabled",
    });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test("asset detail offers keyboard tabs and returns to the filtered library", async ({
  page,
}) => {
  await fixture(page);
  await expect(page.locator(".asset-preview img").first()).toBeVisible();
  await capture(page, "library");
  await page.getByRole("textbox", { name: "Search videos" }).fill("Movimiento");
  await page.getByRole("button", { name: /Movimiento al aire libre/ }).click();
  await expect(
    page.getByRole("heading", { name: asset.title, exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator("video")
        .evaluate((video) => (video as HTMLVideoElement).readyState),
    )
    .toBeGreaterThanOrEqual(2);
  await capture(page, "detail");
  const sharing = page.getByRole("tab", {
    name: "Share and embed",
    exact: true,
  });
  await sharing.click();
  await expect(sharing).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("button", { name: "Configure iframe" }),
  ).toBeVisible();
  await capture(page, "sharing");
  await sharing.press("ArrowRight");
  await expect(
    page.getByRole("tab", { name: "Tracks and subtitles" }),
  ).toBeFocused();
  await expect(
    page.getByRole("tab", { name: "Tracks and subtitles" }),
  ).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Downloads", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Downloads", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Back to library" }).click();
  await expect(
    page.getByRole("textbox", { name: "Search videos" }),
  ).toHaveValue("Movimiento");
  await expect(
    page.getByRole("button", { name: /Movimiento al aire libre/ }),
  ).toBeVisible();
});

test("mobile navigation exposes every section and keeps the page within the viewport", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, "viewer");
  const toggle = page.getByRole("button", { name: "Show navigation" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(
    page.getByRole("link", { name: "Analytics", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "API tokens", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Hide navigation" }).click();
  await page.getByRole("button", { name: /Movimiento al aire libre/ }).click();
  await page.getByRole("tab", { name: "Share and embed", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Create public link", exact: true }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test("resizing from desktop to mobile closes the navigation before displaying content", async ({
  page,
}) => {
  await fixture(page);
  await expect(
    page.getByRole("button", { name: "Hide navigation" }),
  ).toHaveAttribute("aria-expanded", "true");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole("button", { name: "Show navigation" }),
  ).toHaveAttribute("aria-expanded", "false");
  await expect(
    page.getByRole("navigation", { name: "Main navigation" }),
  ).toBeHidden();
  await page.getByRole("button", { name: /Movimiento al aire libre/ }).click();
  await expect(
    page.getByRole("heading", { name: asset.title, exact: true }),
  ).toBeVisible();
});

test("login preserves its real authentication controls", async ({ page }) => {
  await page.route("**/dashboard/session", (route) =>
    route.fulfill({ status: 401, json: { message: "Sign in." } }),
  );
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Sign in", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Email address", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Forgot your password?" }),
  ).toHaveAttribute("href", "/forgot-password");
  await capture(page, "login");
});

test("public pages keep working navigation", async ({ page }) => {
  test.skip(
    process.env.VERIFY_PUBLIC_SITES !== "1",
    "Start the separate site and docs previews to check public navigation.",
  );
  test.setTimeout(60000);
  await page.goto("http://127.0.0.1:5180/");
  await expect(page.locator("h1")).toContainText("Your video.");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(page.locator("#stage-title")).toContainText(
    "Playback that adapts",
  );
  await expect(page.locator("#stage-guide")).toHaveAttribute(
    "href",
    "http://127.0.0.1:5181/player/",
  );
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Why Orilla", exact: true })
    .click();
  await expect(page.locator("#why-title")).toBeInViewport();
  await expect(
    page.getByRole("link", { name: "Why choose Orilla" }),
  ).toHaveAttribute("href", "http://127.0.0.1:5181/why-orilla/");
  await capture(page, "landing");
  await page.goto("http://127.0.0.1:5181/");
  await page.locator("header select").selectOption("light");
  await expect(page.locator("h1")).toContainText("Build with video.");
  await capture(page, "docs");
  await page.getByRole("link", { name: "Start the API quickstart" }).click();
  await expect(page).toHaveURL("http://127.0.0.1:5181/quickstart/");
  await expect(page.locator("h1")).toContainText("Play your first video");
  await expect(page.locator("main")).toContainText(
    "node --env-file=.env first-video.mjs",
  );
  await page.goto("http://127.0.0.1:5181/why-orilla/");
  await expect(page.locator("h1")).toHaveText("Why Orilla");
  await page.goto("http://127.0.0.1:5181/fundamentals/");
  await expect(page.locator("h1")).toHaveText("Fundamentals");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const search = page.getByRole("dialog", { name: "Search", exact: true });
  await search.getByPlaceholder("Search", { exact: true }).fill("Usage");
  await expect(
    search.getByRole("link", { name: /Review usage and export CSV/i }).first(),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator("header select").selectOption("dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await capture(page, "docs-dark");
  await page.locator("header select").selectOption("light");
  await page.goto("http://127.0.0.1:5181/usage/");
  await expect(page.locator("h1")).toContainText("Review usage and export CSV");
  await capture(page, "docs-usage");
  await page.goto("http://127.0.0.1:5181/consumo/");
  await expect(page).toHaveURL("http://127.0.0.1:5181/usage/");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("h1")).toContainText("Review usage and export CSV");
});
