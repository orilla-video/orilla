import { test, expect, type Page } from "@playwright/test";
test.setTimeout(15000);
const base =
  "/organizations/organization/environments/environment/environments";
const standalone = {
  mode: "standalone",
  canCreateOrganizations: true,
  canCreateEnvironments: true,
  canEditQuotas: true,
};
const managed = {
  mode: "managed",
  canCreateOrganizations: false,
  canCreateEnvironments: false,
  canEditQuotas: false,
};
async function fixture(
  page: Page,
  options: {
    mode?: "standalone" | "managed";
    empty?: boolean;
    error?: boolean;
    late?: boolean;
  } = {},
) {
  let mode = options.mode ?? "managed",
    error = !!options.error,
    user = "first",
    release: (() => void) | undefined;
  await page.route(
    (url) => url.pathname.startsWith("/dashboard/"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/session") || path.endsWith("/login"))
        return route.fulfill({
          json: {
            user: {
              id: user,
              email: "operator@test.invalid",
              name: "Operator",
            },
            csrf: "fixture",
          },
        });
      if (path.endsWith("/capabilities")) {
        const requestedUser = user;
        if (options.late && requestedUser === "first")
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return route.fulfill({
          status: error ? 503 : 200,
          json: error
            ? { message: "Administration permissions unavailable." }
            : requestedUser === "first" && options.late
              ? standalone
              : mode === "managed"
                ? managed
                : standalone,
        });
      }
      if (path.endsWith("/organizations"))
        return route.fulfill({
          json: {
            data: options.empty
              ? []
              : [
                  {
                    id: "organization",
                    name: "Workspace",
                    role: "admin",
                    environments: [{ id: "environment", name: "Production" }],
                  },
                ],
          },
        });
      if (path.endsWith("/quotas"))
        return route.fulfill({
          json: {
            data: {
              max_assets: 20,
              max_active_ingests: 1,
              max_source_bytes: null,
              max_derived_bytes: null,
              derived_baseline_missing: "0",
              source_bytes_reserved: "0",
              derived_bytes_reserved: "0",
              retained_assets: 0,
              active_ingests: 0,
            },
          },
        });
      return route.fulfill({ json: { data: [] } });
    },
  );
  await page.route(
    (url) => url.pathname.startsWith("/v1/"),
    (r) => r.fulfill({ json: { data: [] } }),
  );
  return {
    recover: () => {
      error = false;
      mode = "managed";
    },
    switchUser: () => {
      user = "second";
    },
    releaseOld: async () => {
      const response = page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/dashboard/capabilities",
      );
      release?.();
      await response;
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    },
  };
}
for (const mode of ["standalone", "managed"] as const)
  test(`${mode} administration preserves the matching controls`, async ({
    page,
  }) => {
    await fixture(page, { mode });
    await page.goto(base);
    await expect(
      page.getByRole("heading", { name: "Organizations and environments" }),
    ).toBeVisible();
    if (mode === "standalone") {
      await expect(
        page.getByRole("button", { name: "Create organization", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Create environment", exact: true }),
      ).toBeVisible();
    } else {
      await expect(
        page.getByText("Managed by your service provider.", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Create organization", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Create environment", exact: true }),
      ).toHaveCount(0);
    }
    await page
      .getByRole("button", { name: "Usage limits", exact: true })
      .click();
    const save = page.getByRole("button", { name: "Save limits", exact: true });
    if (mode === "standalone") await expect(save).toBeVisible();
    else await expect(save).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: test.info().outputPath(`core-${mode}-${width}.png`),
        fullPage: true,
      });
    }
  });
test("unknown capability state fails closed and offers retry on setup", async ({
  page,
}) => {
  const f = await fixture(page, { error: true, empty: true });
  await page.goto("/setup");
  await expect(
    page.getByText("Administration permissions unavailable.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create organization", exact: true }),
  ).toHaveCount(0);
  f.recover();
  await page
    .getByRole("button", { name: "Retry permissions", exact: true })
    .click();
  await expect(
    page.getByText("Managed by your service provider.", { exact: true }),
  ).toBeVisible();
});
test("a late standalone response cannot grant managed controls after session change", async ({
  page,
}) => {
  const f = await fixture(page, { empty: true, late: true });
  await page.goto("/setup");
  await expect(
    page.getByRole("heading", { name: "Organizations and environments" }),
  ).toBeVisible();
  f.switchUser();
  await page.evaluate(() =>
    window.dispatchEvent(new Event("orilla-session-expired")),
  );
  await page
    .getByLabel("Email address", { exact: true })
    .fill("operator@test.invalid");
  await page.getByLabel("Password", { exact: true }).fill("fixture");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByText("Managed by your service provider.", { exact: true }),
  ).toBeVisible();
  await f.releaseOld();
  await expect(
    page.getByRole("button", { name: "Create organization", exact: true }),
  ).toHaveCount(0);
});
