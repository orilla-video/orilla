import { selectMainNavigation } from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { pool, transaction } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { recordAlertTransition } from "../../apps/api/src/modules/analytics/alert-transitions.js";
import { thresholdConfig } from "../../packages/data/src/alert-threshold.js";

for (const width of [1440, 390]) {
  test(`incident pagination keeps a way back when open results shrink at ${width}px`, async ({
    page,
  }) => {
    page.setDefaultTimeout(8000);
    await page.setViewportSize({ width, height: 900 });
    const org = randomUUID(),
      env = randomUUID(),
      user = randomUUID();
    const email = `incident-pagination-${user}@example.test`,
      password = "Incident pagination fixture123!";
    try {
      await pool.query(
        "INSERT INTO organizations(id,name) VALUES($1,'Incident pagination fixture')",
        [org],
      );
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Incident pagination fixture')",
        [env],
      );
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Paginación')",
        [env, org],
      );
      await pool.query(
        "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector de incidentes',$3)",
        [user, email, await hashPassword(password)],
      );
      await pool.query(
        "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
        [org, user],
      );
      const ids = await transaction(async (db) => {
        const ids: string[] = [],
          at = Date.now() - 120000;
        for (let index = 0; index < 26; index++) {
          const id = await recordAlertTransition(db, {
            tenantId: env,
            ruleId: randomUUID(),
            ruleVersion: 1,
            configuration: {
              ...thresholdConfig({
                metric: "current-concurrent-viewers",
                threshold: 10,
              }),
              name: `Incident ${index + 1}`,
              filters: [],
              webhook_endpoint_ids: [],
            },
            processedAt: at + 60000,
            sample: {
              at: at + 60000,
              value: 12,
              concurrentViewers: 12,
              averageConcurrentViewers: 12,
              populationSize: 12,
            },
            transition: {
              type: "opened",
              startedAt: at,
              detectedAt: at + 60000,
              resolvedAt: null,
              value: 12,
              peakValue: 12,
            },
          });
          ids.push(id!);
        }
        return ids;
      });
      await page.goto("/");
      await page.getByLabel("Email address", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await selectMainNavigation(page, "Analytics");
      await page.getByLabel("Environment", { exact: true }).selectOption(env);
      await page.getByRole("button", { name: "Alerts", exact: true }).click();
      const region = page.getByRole("region", {
        name: "Environment alerts",
        exact: true,
      });
      const next = region.getByRole("button", {
        name: "Next incidents page",
        exact: true,
      });
      const previous = region.getByRole("button", {
        name: "Previous incidents page",
        exact: true,
      });
      await expect(
        region
          .getByRole("table", { name: "Incident history" })
          .getByRole("row"),
      ).toHaveCount(26);
      await next.click();
      await expect(region.getByText("Page 2", { exact: true })).toBeVisible();
      await expect(
        region
          .getByRole("table", { name: "Incident history" })
          .getByRole("row"),
      ).toHaveCount(2);
      const close =
        "UPDATE data_incidents SET status='closed',resolved_at=now(),closed_at=now(),resolution_reason='recovered' WHERE tenant_id=$1";
      await pool.query(close + " AND id=$2", [env, ids[0]]);
      await region
        .getByRole("button", { name: "Refresh alerts", exact: true })
        .click();
      await expect(
        region.getByText("There are no incidents in this selection.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(previous).toBeEnabled();
      await expect(next).toBeDisabled();
      await pool.query(close, [env]);
      const emptyResponse = page.waitForResponse(
        (response) =>
          response.url().includes("/v1/data/incidents?") &&
          response.request().method() === "GET",
      );
      await region
        .getByRole("button", { name: "Refresh alerts", exact: true })
        .click();
      expect((await (await emptyResponse).json()).total_row_count).toBe(0);
      await expect(previous).toBeEnabled();
      await expect(next).toBeDisabled();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      const screenshot = test
        .info()
        .outputPath(`incidents-empty-page-${width}.png`);
      await region.screenshot({ path: screenshot });
      await test.info().attach(`incidents-empty-page-${width}`, {
        path: screenshot,
        contentType: "image/png",
      });
      await previous.click();
      await expect(
        region.getByText("There are no incidents in this selection.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(previous).toHaveCount(0);
      await expect(next).toHaveCount(0);
    } finally {
      await page.close();
      await pool.query("DELETE FROM tenants WHERE id=$1", [env]);
      await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
      await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
    }
  });
}
