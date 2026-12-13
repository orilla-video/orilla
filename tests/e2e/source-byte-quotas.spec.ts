import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";

async function fixture(
  page: Page,
  options: { legacy?: boolean; readonly?: boolean } = {},
) {
  const writes: Record<string, unknown>[] = [];
  let data = {
    max_assets: 12,
    max_active_ingests: 2,
    retained_assets: 3,
    active_ingests: 1,
    ...(options.legacy
      ? {}
      : {
          max_source_bytes: "1073741824" as string | null,
          source_bytes_reserved: "536870912",
        }),
  };
  await page.route(
    "**/dashboard/environments/fixture/quotas",
    async (route) => {
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON();
        writes.push(body);
        data = {
          ...data,
          ...body,
          ...(body.max_source_bytes == null
            ? {}
            : { max_source_bytes: String(body.max_source_bytes) }),
        };
      }
      await route.fulfill({ json: { data } });
    },
  );
  await page.goto(
    `/@fs${process.cwd()}/tests/e2e/fixtures/source-byte-quotas.html${options.readonly ? "?readonly" : ""}`,
  );
  await expect(
    page.getByRole("heading", { name: "Usage limits" }),
  ).toBeVisible();
  return writes;
}

for (const [label, width, height] of [
  ["desktop", 1440, 900],
  ["narrow", 390, 844],
] as const) {
  test(`source budgets save fractional GiB, zero and unlimited at ${label} width`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const writes = await fixture(page);
    await expect(
      page.getByText("536,870,912 source bytes reserved", { exact: true }),
    ).toBeVisible();
    const input = page.getByLabel("Maximum source budget (GiB)");
    await expect(input).toHaveValue("1");
    for (const [value, expected] of [
      ["2.5", 2684354560],
      ["0", 0],
      ["", null],
    ] as const) {
      await input.fill(value);
      await page.getByRole("button", { name: "Save limits" }).click();
      await expect(page.getByRole("status")).toHaveText(
        "Environment limits saved.",
      );
      expect(writes.at(-1)).toEqual({
        max_assets: 12,
        max_active_ingests: 2,
        max_source_bytes: expected,
      });
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await mkdir(".local/source-byte-quotas", { recursive: true });
    await page.screenshot({
      path: `.local/source-byte-quotas/${label}.png`,
      fullPage: true,
    });
  });
}

test("viewers see exact budget and reserved bytes without editing controls", async ({
  page,
}) => {
  const writes = await fixture(page, { readonly: true });
  await expect(
    page.getByText(/Source budget: 1,073,741,824 bytes/),
  ).toBeVisible();
  await expect(
    page.getByText("536,870,912 source bytes reserved", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("spinbutton")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save limits" })).toHaveCount(
    0,
  );
  expect(writes).toHaveLength(0);
});

test("legacy server responses keep the existing two-field request contract", async ({
  page,
}) => {
  const writes = await fixture(page, { legacy: true });
  await expect(page.getByLabel("Maximum source budget (GiB)")).toHaveCount(0);
  await page.getByLabel("Maximum retained videos").fill("10");
  await page.getByRole("button", { name: "Save limits" }).click();
  await expect(page.getByRole("status")).toHaveText(
    "Environment limits saved.",
  );
  expect(writes).toEqual([{ max_assets: 10, max_active_ingests: 2 }]);
});
