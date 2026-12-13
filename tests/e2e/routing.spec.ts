import { test, expect, type Page } from "@playwright/test";
import { selectMainNavigation } from "./fixtures/library-navigation";

test.setTimeout(15000);
const base = "/organizations/organization/environments/environment";
async function fixture(page: Page, role = "admin") {
  await page.route(
    (url) => url.pathname.startsWith("/dashboard/"),
    (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/capabilities"))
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
              name: "Operator",
              email: "operator@example.test",
            },
            csrf: "routing-fixture",
          },
        });
      if (path.endsWith("/organizations"))
        return route.fulfill({
          json: {
            data: [
              {
                id: "organization",
                name: "Routing studio",
                role,
                environments: [
                  { id: "environment", name: "Development" },
                  { id: "other", name: "Other environment" },
                ],
              },
              {
                id: "empty-organization",
                name: "Empty studio",
                role,
                environments: [],
              },
            ],
          },
        });
      return route.fulfill({
        json: {
          data: [],
          preference: {
            time_zone: "local",
            active_preset_id: null,
            version: 1,
          },
        },
      });
    },
  );
  await page.route("**/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v1/assets") return route.fulfill({ json: { data: [] } });
    if (path === "/v1/assets/deep-asset")
      return route.fulfill({
        json: {
          id: "deep-asset",
          title: "Deep-linked video",
          filename: "video.mp4",
          status: "processing",
          duration: null,
          source_size: 100,
          variants: [],
          created_at: "2026-10-16T10:00:00Z",
        },
      });
    if (path.startsWith("/v1/assets/"))
      return route.fulfill({
        status: 404,
        json: { message: "Video not found." },
      });
    if (path.includes("/overall"))
      return route.fulfill({ json: { data: { value: null } } });
    return route.fulfill({ json: { data: [], total_row_count: 0 } });
  });
}
test("deep links and reload restore an authorized workspace page", async ({
  page,
}) => {
  await fixture(page);
  await page.goto(base + "/analytics");
  await expect(
    page.getByRole("heading", { name: "Analytics", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Analytics", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Environment", { exact: true })).toHaveValue(
    "environment",
  );
});
test("navigation updates URLs and Back/Forward restore pages", async ({
  page,
}) => {
  await fixture(page);
  await page.goto("/");
  await selectMainNavigation(page, "Analytics");
  await expect(page).toHaveURL(base + "/analytics");
  await selectMainNavigation(page, "Library");
  await expect(page).toHaveURL(base + "/library");
  await page.goBack();
  await expect(
    page.getByRole("heading", { name: "Analytics", exact: true }),
  ).toBeVisible();
  await page.goForward();
  await expect(
    page.getByRole("heading", { name: "Video library", exact: true }),
  ).toBeVisible();
});
test("an unknown environment does not silently load another scope", async ({
  page,
}) => {
  await fixture(page);
  let scopedRequests = 0;
  page.on("request", (r) => {
    if (r.url().includes("/v1/")) scopedRequests++;
  });
  await page.goto(
    "/organizations/organization/environments/forbidden/analytics",
  );
  await expect(
    page.getByRole("heading", { name: "Workspace unavailable", exact: true }),
  ).toBeVisible();
  expect(scopedRequests).toBe(0);
});
test("asset detail deep links load outside the first library page", async ({
  page,
}) => {
  await fixture(page);
  await page.goto(base + "/library/deep-asset");
  await expect(
    page.getByRole("heading", { name: "Deep-linked video", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Deep-linked video", exact: true }),
  ).toBeVisible();
});

test("unknown pages and organizations provide explicit recovery", async ({
  page,
}) => {
  await fixture(page);
  await page.goto(base + "/missing-page");
  await expect(
    page.getByRole("heading", { name: "Page not found" }),
  ).toBeVisible();
  await page.goto("/organizations/foreign/environments/environment/library");
  await expect(
    page.getByRole("heading", { name: "Workspace unavailable" }),
  ).toBeVisible();
});
test("reader cannot open token administration by typing a URL", async ({
  page,
}) => {
  await fixture(page, "viewer");
  let writes = 0;
  page.on("request", (r) => {
    if (r.method() !== "GET") writes++;
  });
  await page.goto(base + "/tokens");
  await expect(
    page.getByRole("heading", { name: "Access restricted" }),
  ).toBeVisible();
  expect(writes).toBe(0);
});
test("analytics filter URLs survive reload and browser history", async ({
  page,
}) => {
  await fixture(page);
  await page.goto(
    base + "/analytics?period=7%3Adays&video=deep-asset&campaign=retained",
  );
  const period = page.getByRole("combobox", { name: "Period", exact: true });
  await expect(period).toHaveValue("7:days");
  await period.selectOption("30:days");
  await expect
    .poll(() => new URL(page.url()).searchParams.get("period"))
    .toBe("30:days");
  expect(new URL(page.url()).searchParams.get("campaign")).toBe("retained");
  await page.goBack();
  await expect(period).toHaveValue("7:days");
  await page.reload();
  await expect(period).toHaveValue("7:days");
  await expect(
    page.getByRole("combobox", { name: "Video", exact: true }),
  ).toHaveValue("deep-asset");
});
test("scope changes hide previous library records while loading", async ({
  page,
}) => {
  await fixture(page);
  let release = () => {},
    entered = () => {};
  const gate = new Promise<void>((r) => (release = r)),
    pending = new Promise<void>((r) => (entered = r));
  await page.route(
    (url) => url.pathname === "/v1/assets",
    async (route) => {
      const other = route.request().headers()["x-environment-id"] === "other";
      if (other) {
        entered();
        await gate;
      }
      await route.fulfill({
        json: {
          data: [
            {
              id: other ? "new" : "old",
              title: other ? "New scope video" : "Old scope video",
              filename: "fixture.mp4",
              status: "processing",
              duration: null,
              source_size: 100,
              variants: [],
              created_at: "2026-10-16T10:00:00Z",
            },
          ],
        },
      });
    },
  );
  try {
    await page.goto(base + "/library");
    await expect(
      page.getByText("Old scope video", { exact: true }),
    ).toBeVisible();
    await page.getByLabel("Environment", { exact: true }).selectOption("other");
    await pending;
    await expect(
      page.getByText("Old scope video", { exact: true }),
    ).toBeHidden();
    release();
    await expect(
      page.getByText("New scope video", { exact: true }),
    ).toBeVisible();
  } finally {
    release();
  }
});
test("an unavailable asset keeps its URL and offers return to library", async ({
  page,
}) => {
  await fixture(page);
  await page.goto(base + "/library/missing");
  await expect(
    page.getByRole("region", { name: "Video details" }),
  ).toContainText("Video not found.");
  await expect(page).toHaveURL(base + "/library/missing");
  await page
    .getByRole("button", { name: "Back to library", exact: true })
    .click();
  await expect(page).toHaveURL(base + "/library");
});
test("browser Back preserves an active upload workspace", async ({ page }) => {
  await fixture(page);
  let entered = () => {},
    release = () => {};
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  await page.route(
    (url) => url.pathname === "/v1/uploads",
    async (route) => {
      entered();
      await gate;
      await route.abort("failed").catch(() => {});
    },
  );
  try {
    await page.goto(base + "/analytics");
    await selectMainNavigation(page, "Library");
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    await page.locator(".file-picker input").setInputFiles({
      name: "in-progress.mp4",
      mimeType: "video/mp4",
      buffer: Buffer.alloc(2048, 7),
    });
    await started;
    await expect(
      page.getByRole("link", { name: "Analytics", exact: true }),
    ).toHaveAttribute("aria-disabled", "true");
    await page.goBack();
    await expect(page).toHaveURL(base + "/library");
    await expect(
      page.getByRole("heading", { name: "Video library", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("Wait for the upload");
  } finally {
    release();
  }
});

test("setup honors an explicitly selected organization without environments", async ({
  page,
}) => {
  await fixture(page);
  await page.goto("/setup?organization=empty-organization");
  await expect(
    page.getByRole("heading", { name: "Empty studio", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByLabel("Environment name", { exact: true }),
  ).toBeVisible();
});
test("trailing slash does not bypass reader token guard", async ({ page }) => {
  await fixture(page, "viewer");
  await page.goto(base + "/tokens/");
  await expect(
    page.getByRole("heading", { name: "Access restricted", exact: true }),
  ).toBeVisible();
});

test("library filter URLs survive detail navigation and reload", async ({
  page,
}) => {
  await fixture(page);
  await page.goto(base + "/library?q=Deep&status=processing");
  const query = page.getByRole("textbox", {
    name: "Search videos",
    exact: true,
  });
  await expect(query).toHaveValue("Deep");
  await expect(
    page.getByRole("combobox", { name: "Video status", exact: true }),
  ).toHaveValue("processing");
  await page.reload();
  await expect(query).toHaveValue("Deep");
});

test("late session restoration cannot overwrite a newly authenticated identity", async ({
  page,
}) => {
  await fixture(page);
  let release = () => {},
    entered = () => {};
  const gate = new Promise<void>((r) => (release = r)),
    started = new Promise<void>((r) => (entered = r));
  await page.route(
    (url) => url.pathname === "/dashboard/session",
    async (route) => {
      entered();
      await gate;
      await route.fulfill({
        json: {
          user: {
            id: "old-user",
            name: "Previous operator",
            email: "old@example.test",
          },
          csrf: "old-csrf",
        },
      });
    },
  );
  await page.route(
    (url) => url.pathname === "/dashboard/login",
    (route) =>
      route.fulfill({
        json: {
          user: {
            id: "new-user",
            name: "New operator",
            email: "new@example.test",
          },
          csrf: "new-csrf",
        },
      }),
  );
  try {
    await page.goto("/login");
    await started;
    await page
      .getByLabel("Email address", { exact: true })
      .fill("new@example.test");
    await page.getByLabel("Password", { exact: true }).fill("test password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByText("New operator", { exact: true }).first(),
    ).toBeVisible();
    const reply = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/dashboard/session",
    );
    release();
    await (await reply).finished();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(
      page.getByText("New operator", { exact: true }).first(),
    ).toBeVisible();
    await expect(
      page.getByText("Previous operator", { exact: true }),
    ).toBeHidden();
  } finally {
    release();
  }
});
test("a deleted asset DTO gives an unavailable detail instead of endless loading", async ({
  page,
}) => {
  await fixture(page);
  await page.route(
    (url) => url.pathname === "/v1/assets/deleted",
    (route) =>
      route.fulfill({
        json: {
          id: "deleted",
          title: "Deleted video",
          filename: "deleted.mp4",
          status: "deleted",
          duration: null,
          source_size: 0,
          variants: [],
          created_at: "2026-10-16T10:00:00Z",
        },
      }),
  );
  await page.goto(base + "/library/deleted");
  await expect(
    page.getByRole("region", { name: "Video details" }),
  ).toContainText("no longer available");
  await page
    .getByRole("button", { name: "Back to library", exact: true })
    .click();
  await expect(page).toHaveURL(base + "/library");
});
for (const [path, heading] of [
  ["team", "Team"],
  ["account", "My account"],
  ["environments", "Organizations and environments"],
  ["tokens", "API tokens"],
] as const) {
  test(`administration ${path} accepts a trailing slash`, async ({ page }) => {
    await fixture(page);
    await page.goto(base + "/" + path + "/");
    await expect(
      page.getByRole("heading", { name: heading, exact: true }),
    ).toBeVisible();
  });
}
