import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
async function fixture(
  page: Page,
  options: {
    missing?: boolean;
    readonly?: boolean;
    legacy?: boolean;
    finiteMissing?: boolean;
  } = {},
) {
  page.setDefaultTimeout(5000);
  const writes: Record<string, unknown>[] = [];
  let data: Record<string, unknown> = {
    max_assets: 12,
    max_active_ingests: 2,
    retained_assets: 3,
    active_ingests: 1,
    max_source_bytes: "1073741824",
    source_bytes_reserved: "536870912",
    ...(options.legacy
      ? {}
      : {
          max_derived_bytes:
            options.missing && !options.finiteMissing ? null : "2147483648",
          derived_bytes_reserved: options.missing ? null : "1073741824",
          derived_baseline_missing: options.missing ? "2" : "0",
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
          max_derived_bytes:
            body.max_derived_bytes == null
              ? null
              : String(body.max_derived_bytes),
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
  ["desktop", 1440, 1000],
  ["mobile", 390, 844],
] as const) {
  test(`derived budget saves fractional GiB, zero and unlimited at ${label} width`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const writes = await fixture(page);
    const input = page.getByLabel("Maximum derived file budget (GiB)");
    await expect(input).toHaveValue("2");
    await expect(
      page.getByText("1,073,741,824 derived bytes reserved", { exact: true }),
    ).toBeVisible();
    for (const [value, want] of [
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
        max_source_bytes: 1073741824,
        max_derived_bytes: want,
      });
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await mkdir(".local/derived-byte-quotas", { recursive: true });
    await page.screenshot({
      path: `.local/derived-byte-quotas/${label}.png`,
      fullPage: true,
    });
  });
}
test("incomplete inventory stays unknown and cannot enable a finite budget", async ({
  page,
}) => {
  const writes = await fixture(page, { missing: true });
  await expect(
    page.getByLabel("Maximum derived file budget (GiB)"),
  ).toBeDisabled();
  await expect(
    page.getByText(/Derived inventory incomplete: 2 videos/),
  ).toBeVisible();
  await expect(
    page.getByText("0 derived bytes reserved", { exact: true }),
  ).toHaveCount(0);
  await page.getByLabel("Maximum retained videos").fill("10");
  await page.getByRole("button", { name: "Save limits" }).click();
  await expect(page.getByRole("status")).toHaveText(
    "Environment limits saved.",
  );
  expect(writes.at(-1)).not.toHaveProperty("max_derived_bytes");
});
test("viewers read derived usage and budget without editing controls", async ({
  page,
}) => {
  const writes = await fixture(page, { readonly: true });
  await expect(
    page.getByText(/Derived file budget: 2,147,483,648 bytes/),
  ).toBeVisible();
  await expect(
    page.getByText("1,073,741,824 derived bytes reserved", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("spinbutton")).toHaveCount(0);
  expect(writes).toHaveLength(0);
});
test("older API responses preserve their existing request contract", async ({
  page,
}) => {
  const writes = await fixture(page, { legacy: true });
  await expect(
    page.getByLabel("Maximum derived file budget (GiB)"),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Save limits" }).click();
  await expect(page.getByRole("status")).toHaveText(
    "Environment limits saved.",
  );
  expect(writes.at(-1)).not.toHaveProperty("max_derived_bytes");
});
test("pending inventory can clear an existing finite limit", async ({
  page,
}) => {
  const writes = await fixture(page, { missing: true, finiteMissing: true });
  await page.getByRole("button", { name: "Remove derived file limit" }).click();
  await page.getByRole("button", { name: "Save limits" }).click();
  await expect(page.getByRole("status")).toHaveText(
    "Environment limits saved.",
  );
  expect(writes.at(-1)?.max_derived_bytes).toBeNull();
});
