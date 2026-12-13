import { type Page } from "@playwright/test";

type AnalyticsView =
  | "Overview"
  | "Views"
  | "Playback errors"
  | "Engagement map"
  | "Quality and mode"
  | "Compare metrics"
  | "Alerts"
  | "Annotations"
  | "Export views"
  | "Analytics settings";

export async function selectAnalyticsView(page: Page, name: AnalyticsView) {
  if (["Annotations", "Export views", "Analytics settings"].includes(name)) {
    const tools = page.locator("details.analytics-tools");
    await tools.waitFor({ state: "visible" });
    if (!(await tools.evaluate((node: HTMLDetailsElement) => node.open)))
      await tools.locator("summary").click();
    await tools.getByRole("button", { name, exact: true }).click();
    return;
  }
  const navigation = page.getByRole("navigation", {
    name: "Analytics sections",
    exact: true,
  });
  if (name === "Playback errors") {
    await navigation
      .getByRole("button", { name: "Views", exact: true })
      .click();
    await page
      .getByRole("navigation", { name: "Explore views", exact: true })
      .getByRole("button", { name, exact: true })
      .click();
  } else if (name === "Engagement map" || name === "Quality and mode") {
    await navigation
      .getByRole("button", { name: "Content", exact: true })
      .click();
    await page
      .getByRole("navigation", { name: "Analyze content", exact: true })
      .getByRole("button", { name, exact: true })
      .click();
  } else {
    await navigation.getByRole("button", { name, exact: true }).click();
  }
}
