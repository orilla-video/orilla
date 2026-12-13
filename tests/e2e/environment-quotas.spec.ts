import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";

test("admin saves and clears environment limits on desktop and mobile", async ({
  page,
}) => {
  page.setDefaultTimeout(10000);
  const org = randomUUID(),
    environment = randomUUID(),
    user = randomUUID();
  const email = `quotas-${user}@example.test`,
    password = "Quota browser fixture 123!";
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Quota browser fixture')",
    [org],
  );
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Quota browser fixture')",
    [environment],
  );
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Production')",
    [environment, org],
  );
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Quota administrator',$3)",
    [user, email, await hashPassword(password)],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",
    [org, user],
  );
  try {
    await page.goto("/login");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Video library", exact: true }),
    ).toBeVisible();
    await page.goto(
      `/organizations/${org}/environments/${environment}/environments`,
    );
    await page
      .getByRole("button", { name: "Usage limits", exact: true })
      .click();
    const section = page.getByRole("region", {
      name: "Environment usage limits",
    });
    await section.getByLabel("Maximum retained videos").fill("12");
    await section.getByLabel("Maximum active uploads and imports").fill("2");
    await section.getByRole("button", { name: "Save limits" }).click();
    await expect(section.getByRole("status")).toHaveText(
      "Environment limits saved.",
    );
    await page.reload();
    await page
      .getByRole("button", { name: "Usage limits", exact: true })
      .click();
    await expect(section.getByLabel("Maximum retained videos")).toHaveValue(
      "12",
    );
    await expect(
      section.getByLabel("Maximum active uploads and imports"),
    ).toHaveValue("2");
    await mkdir("apps/web/.impeccable/review/quotas", { recursive: true });
    for (const [name, width, height] of [
      ["desktop", 1440, 1000],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect(section.getByLabel("Maximum retained videos")).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: `apps/web/.impeccable/review/quotas/${name}.png`,
        fullPage: true,
      });
    }
    await section.getByLabel("Maximum retained videos").fill("");
    await section.getByLabel("Maximum active uploads and imports").fill("");
    await section.getByRole("button", { name: "Save limits" }).click();
    await expect(section.getByRole("status")).toHaveText(
      "Environment limits saved.",
    );
    const row = (
      await pool.query(
        "SELECT max_assets,max_active_ingests FROM environment_quotas WHERE tenant_id=$1",
        [environment],
      )
    ).rows[0];
    expect(row).toEqual({ max_assets: null, max_active_ingests: null });
  } finally {
    await pool.query("DELETE FROM tenants WHERE id=$1", [environment]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
    await pool.end();
  }
});
