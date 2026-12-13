import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { selectMainNavigation } from "./fixtures/library-navigation";

test.setTimeout(20000);
async function analyticsFixture(page: Page) {
  await page.route(
    /\/dashboard\/(session|capabilities|organizations|environments)(?:\?|$|\/)/,
    (route) => {
      const path = new URL(route.request().url()).pathname;
      const preference = {
        time_zone: "local",
        active_preset_id: null,
        version: 1,
      };
      if (path === "/dashboard/capabilities")
        return route.fulfill({
          json: {
            mode: "standalone",
            canCreateOrganizations: true,
            canCreateEnvironments: true,
            canEditQuotas: true,
          },
        });
      if (path.endsWith("/session"))
        return route.fulfill({
          json: {
            user: {
              id: "operator",
              name: "Team Orilla",
              email: "operator@example.test",
            },
            csrf: "layout-fixture",
          },
        });
      if (path.endsWith("/organizations"))
        return route.fulfill({
          json: {
            data: [
              {
                id: "organization",
                name: "Estudio de demostración",
                role: "admin",
                environments: [{ id: "environment", name: "Desarrollo" }],
              },
            ],
          },
        });
      return route.fulfill({
        json: path.endsWith("/analytics-preferences")
          ? preference
          : { data: [], preference },
      });
    },
  );
  await page.route("**/v1/**", (route) => {
    const url = new URL(route.request().url()),
      path = url.pathname;
    let data: unknown = [];
    if (path.endsWith("/collection-keys"))
      data = [
        {
          id: "collection",
          name: "Website",
          collection_key: "public-demo",
          revoked_at: null,
          created_at: "2026-10-16T12:00:00Z",
        },
      ];
    else if (path.endsWith("/video-views"))
      data = [
        {
          id: "view",
          video_id: "video",
          video_title: "Movimiento al aire libre",
          view_start: "2026-10-16T12:00:00Z",
          watch_time: 30000,
          video_startup_failure: false,
          playback_failure: false,
          has_fatal_error: false,
        },
      ];
    else if (path.endsWith("/errors"))
      data = [
        {
          id: 42,
          message: "Could not load un segmento",
          count: 3,
          percentage: 0.025,
          severity: "fatal",
          business_exception: "false",
        },
      ];
    else if (path.includes("/metrics/") && path.endsWith("/overall"))
      data = {
        value: path.includes("/views/")
          ? 128
          : path.includes("unique_viewers")
            ? 93
            : path.includes("playing_time")
              ? 3600000
              : path.includes("startup")
                ? 450
                : 0.025,
      };
    else if (path.endsWith("/metrics/views/timeseries"))
      data = [
        ["2026-10-16T10:00:00Z", 32, 32],
        ["2026-10-16T11:00:00Z", 56, 56],
        ["2026-10-16T12:00:00Z", 40, 40],
      ];
    else if (path.includes("/monitoring/"))
      data = [{ date: "2026-10-16T12:00:00Z", value: 4 }];
    else if (path.endsWith("/dimensions/video_id"))
      data = [{ value: "video", display_value: "Movimiento al aire libre" }];
    return route.fulfill({
      json: { data, total_row_count: Array.isArray(data) ? data.length : 1 },
    });
  });
  await page.goto("/");
  await selectMainNavigation(page, "Analytics");
  await expect(page.locator(".analytics-statistics")).toBeVisible();
}

async function capture(page: Page, name: string) {
  if (process.env.CAPTURE_ANALYTICS_LAYOUT !== "1") return;
  const root = "apps/web/.impeccable/review/analytics-layout";
  await mkdir(root, { recursive: true });
  for (const [device, width, height] of [
    ["desktop", 1440, 900],
    ["mobile", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.screenshot({
      path: `${root}/${name}-${device}.png`,
      fullPage: true,
      animations: "disabled",
    });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test("analytics starts with a focused summary and preserves filters when exploring views and errors", async ({
  page,
}) => {
  await analyticsFixture(page);
  if (process.env.CAPTURE_ANALYTICS_BEFORE === "1")
    await capture(page, "before");
  await expect(
    page.getByRole("heading", {
      name: "Playback activity",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Views", exact: true }),
  ).toBeHidden();
  await expect(
    page.getByRole("heading", { name: "Playback errors", exact: true }),
  ).toBeHidden();
  await capture(page, "summary");
  await page
    .getByRole("combobox", { name: "Period", exact: true })
    .selectOption("7:days");
  await page
    .getByRole("combobox", { name: "Video", exact: true })
    .selectOption("video");
  await page.getByRole("button", { name: "Views", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Views", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", {
      name: "Playback activity",
      exact: true,
    }),
  ).toBeHidden();
  await capture(page, "views");
  await page
    .getByRole("button", { name: "Playback errors", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Playback errors", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", {
      name: "View playbacks with this error",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Views with this error",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "Period", exact: true }),
  ).toHaveValue("7:days");
  await expect(
    page.getByRole("combobox", { name: "Video", exact: true }),
  ).toHaveValue("video");
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await expect(page.locator(".analytics-statistics")).toBeVisible();
});

test("secondary tools occupy one workspace and remain usable on mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await analyticsFixture(page);
  await page.getByText("Tools", { exact: true }).click();
  await page
    .getByRole("button", { name: "Analytics settings", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Public collection keys",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.locator(".analytics-statistics")).toBeHidden();
  await capture(page, "settings");
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: "Public collection keys",
      exact: true,
    }),
  ).toBeHidden();
  await expect(page.locator(".analytics-statistics")).toBeVisible();
});

test("removing the current section returns to an available workspace", async ({
  page,
}) => {
  await analyticsFixture(page);
  await page.getByRole("button", { name: "Views", exact: true }).click();
  await page
    .getByRole("button", { name: "Playback errors", exact: true })
    .click();
  await page.getByRole("button", { name: "Saved views", exact: true }).click();
  await page
    .getByRole("checkbox", { name: "Playback errors", exact: true })
    .uncheck();
  await expect(
    page.getByRole("heading", {
      name: "Playback activity",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Analytics sections", exact: true })
      .getByRole("button", { name: "Overview", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Views", exact: true }).click();
  await page
    .getByRole("group", { name: "Overview sections", exact: true })
    .getByRole("checkbox", { name: "Views", exact: true })
    .uncheck();
  await expect(
    page.getByRole("heading", {
      name: "Playback activity",
      exact: true,
    }),
  ).toBeVisible();
});
