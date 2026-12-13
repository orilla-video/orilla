import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";

for (const [label, width, height] of [
  ["desktop", 1440, 900],
  ["narrow", 390, 844],
] as const) {
  test(`processing phases remain readable and update without stealing focus at ${label} width`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.goto(
      `/@fs${process.cwd()}/tests/e2e/fixtures/processing-status.html`,
    );
    await expect(
      page.getByRole("heading", { name: "Harbor documentary" }),
    ).toBeVisible();
    for (const [phase, badge, message] of [
      ["queued", "Queued", "Waiting for a worker"],
      ["running", "Processing", "Preparing video versions"],
      ["recovering", "Recovering", "Waiting for processing to resume"],
      ["legacy", "Processing", "Preparing video versions"],
    ]) {
      const button = page.getByRole("button", {
        name: `Set ${phase}`,
        exact: true,
      });
      await button.click();
      await expect(page.locator('[aria-label="Library status"]')).toHaveText(
        badge,
      );
      await expect(page.locator(".detail-facts .status")).toHaveText(badge);
      await expect(page.getByRole("status")).toHaveText(message);
      await expect(button).toBeFocused();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      if (phase === "recovering") {
        await mkdir(".local/processing-status", { recursive: true });
        await page.screenshot({
          path: `.local/processing-status/${label}.png`,
          fullPage: true,
        });
      }
    }
  });
}
