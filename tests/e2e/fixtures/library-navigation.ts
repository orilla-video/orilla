import { expect, type Page } from "@playwright/test";

export async function returnToLibrary(page: Page) {
  const close = page.getByRole("button", {
    name: "Close details",
    exact: true,
  });
  if (await close.isVisible()) await close.click();
}

export async function openLibraryAsset(page: Page, name: string | RegExp) {
  await returnToLibrary(page);
  await page
    .getByRole("region", { name: "Video list", exact: true })
    .getByRole("button", { name })
    .click();
  await expect(page.locator("h1#detail-title")).toBeVisible();
}

export async function closeUpload(page: Page) {
  await returnToLibrary(page);
  await page.getByRole("button", { name: "Close upload", exact: true }).click();
}

export async function selectDetailTab(
  page: Page,
  name: "General" | "Share and embed" | "Tracks and subtitles" | "Downloads",
) {
  await page.getByRole("tab", { name, exact: true }).click();
}

export async function selectMainNavigation(page: Page, name: string) {
  await expect(
    page.getByRole("button", { name: /^(Show|Hide) navigation$/ }),
  ).toBeVisible();
  const show = page.getByRole("button", {
    name: "Show navigation",
    exact: true,
  });
  if (await show.isVisible()) await show.click();
  await page
    .getByRole("navigation", { name: "Main navigation", exact: true })
    .getByRole("link", { name, exact: true })
    .click();
}
