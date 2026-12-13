import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { pool, transaction } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { recordAlertTransition } from "../../apps/api/src/modules/analytics/alert-transitions.js";
import { initialThresholdState } from "../../packages/data/src/alert-threshold.js";

test("operators configure owned alerts, recover an accepted creation, inspect real history, and readers stay read-only", async ({
  page,
}) => {
  page.setDefaultTimeout(8000);
  const org = randomUUID(),
    env = randomUUID(),
    empty = randomUUID(),
    user = randomUUID(),
    email = "alerts-browser-" + user + "@example.test",
    password = "Alert browser fixture123!";
  let finishPost!: () => void;
  const postGate = new Promise<void>((resolve) => {
    finishPost = resolve;
  });
  let finishLoad!: () => void;
  const loadGate = new Promise<void>((resolve) => {
    finishLoad = resolve;
  });
  let initialLoad = true;
  const capture = async (state: string) => {
    if (process.env.CAPTURE_DATA_ALERTS_UI !== "1") return;
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [device, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.scrollTo(0, 0);
        await new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        );
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      await page.screenshot({
        path: `apps/web/.impeccable/review/data-alerts-${state}-${device}.png`,
        fullPage: true,
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const login = async () => {
    await page.goto("/");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("link", { name: "Analytics", exact: true }).click();
    await page.getByLabel("Environment", { exact: true }).selectOption(env);
    await page.getByRole("button", { name: "Alerts", exact: true }).click();
  };
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Data alert browser fixture')",
      [org],
    );
    for (const [id, name] of [
      [env, "Principal"],
      [empty, "Otro entorno"],
    ]) {
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Data alert browser fixture')",
        [id],
      );
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
        [id, org, name],
      );
    }
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Operador de alertas',$3)",
      [user, email, await hashPassword(password)],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'member')",
      [org, user],
    );
    await page.route("**/v1/data/alert-rules", async (route) => {
      if (initialLoad && route.request().method() === "GET") {
        initialLoad = false;
        await loadGate;
        await route.fulfill({
          status: 503,
          json: { message: "Unavailable fixture" },
        });
      } else await route.continue();
    });
    await login();
    const region = page.getByRole("region", {
      name: "Environment alerts",
      exact: true,
    });
    await expect(
      region.getByText("Loading alerts…", { exact: true }),
    ).toBeVisible();
    finishLoad();
    await expect(region.getByRole("alert")).toContainText("Could not refresh");
    await region
      .getByRole("button", { name: "Retry alerts", exact: true })
      .click();
    await expect(
      region.getByText("There are no rules yet.", { exact: true }),
    ).toBeVisible();
    await page.unroute("**/v1/data/alert-rules");
    await region
      .getByRole("button", { name: "Create rule", exact: true })
      .click();
    const form = region.getByRole("form", {
      name: "Configure rule",
      exact: true,
    });
    await form
      .getByLabel("Rule name", { exact: true })
      .fill("Buffer de clases");
    await form
      .getByRole("combobox", { name: "Metric", exact: true })
      .selectOption("current-rebuffering-percentage");
    await form.getByLabel("Threshold (%)", { exact: true }).fill("2");
    await form
      .getByLabel("Rule filters", { exact: true })
      .fill("video_id:clase-1");
    await capture("form");
    let lost = false;
    await page.route("**/v1/data/alert-rules", async (route) => {
      if (route.request().method() === "POST" && !lost) {
        lost = true;
        await route.fetch();
        await postGate;
        await route.abort("failed");
      } else await route.continue();
    });
    await form.getByRole("button", { name: "Save rule", exact: true }).click();
    await expect(form.getByLabel("Rule name", { exact: true })).toBeDisabled();
    finishPost();
    await expect(form.getByRole("alert")).toBeVisible();
    await form.getByRole("button", { name: "Save rule", exact: true }).click();
    await expect(form).toHaveCount(0);
    await page.unroute("**/v1/data/alert-rules");
    const stored = (
      await pool.query("SELECT * FROM data_alert_rules WHERE tenant_id=$1", [
        env,
      ])
    ).rows;
    expect(stored).toHaveLength(1);
    const rule = stored[0];
    expect(rule.configuration).toMatchObject({
      threshold: 0.02,
      filters: ["video_id:clase-1"],
    });
    const rulesTable = region.getByRole("table", {
      name: "Environment alert rules",
      exact: true,
    });
    const row = rulesTable
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name: /^Buffer de clases/ }) });
    await expect(row).toContainText("2");
    await pool.query(
      "UPDATE data_alert_rules SET next_eval_at=now()+interval '1 hour' WHERE id=$1",
      [rule.id],
    );
    const incident = await transaction(async (db) => {
      await db.query(
        "INSERT INTO data_alert_pending_views(rule_id,tenant_id,view_id) VALUES($1,$2,$3),($1,$2,$4)",
        [rule.id, env, randomUUID(), randomUUID()],
      );
      const at = Math.floor((Date.now() - 120000) / 5000) * 5000;
      await db.query("UPDATE data_alert_rules SET state=$2 WHERE id=$1", [
        rule.id,
        JSON.stringify({
          ...initialThresholdState(),
          lastSampleAt: at + 60000,
          open: {
            startedAt: at,
            detectedAt: at + 60000,
            valueOnOpen: 0.05,
            peakValue: 0.05,
          },
        }),
      ]);
      return recordAlertTransition(db, {
        tenantId: env,
        ruleId: rule.id,
        ruleVersion: 1,
        configuration: rule.configuration,
        processedAt: at + 80000,
        sample: {
          at: at + 60000,
          value: 0.05,
          concurrentViewers: 2,
          averageConcurrentViewers: 2,
          populationSize: 2,
        },
        transition: {
          type: "opened",
          startedAt: at,
          detectedAt: at + 60000,
          resolvedAt: null,
          value: 0.05,
          peakValue: 0.05,
        },
      });
    });
    await pool.query(
      `INSERT INTO data_incident_notifications(transition_id,endpoint_id,attempts,last_attempt_at,last_error)
   SELECT id,'synthetic-no-destination',1,now(),'delivery_outcome_unknown' FROM data_incident_transitions WHERE incident_id=$1 AND kind='opened'`,
      [incident],
    );
    await region
      .getByRole("button", { name: "Refresh alerts", exact: true })
      .click();
    await region
      .getByRole("button", {
        name: "View incident Buffer de clases",
        exact: true,
      })
      .click();
    const detail = region.getByRole("region", {
      name: "Incident details",
      exact: true,
    });
    await expect(detail).toContainText("Observed views");
    await expect(detail).toContainText("5");
    await expect(detail).toContainText("Unconfirmed");
    await expect(detail).toContainText("the notification may have arrived");
    await capture("incident");
    await detail
      .getByRole("button", { name: "Close details", exact: true })
      .click();
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await form.getByLabel("Threshold (%)", { exact: true }).fill("3");
    await form.getByRole("button", { name: "Save rule", exact: true }).click();
    await expect(form).toHaveCount(0);
    expect(
      (
        await pool.query("SELECT status FROM data_incidents WHERE id=$1", [
          incident,
        ])
      ).rows[0].status,
    ).toBe("closed");
    await region
      .getByRole("combobox", { name: "Show incidents", exact: true })
      .selectOption("all");
    await region
      .getByRole("button", {
        name: "View incident Buffer de clases",
        exact: true,
      })
      .click();
    await expect(detail).toContainText("Rule changed");
    await detail
      .getByRole("button", { name: "Close details", exact: true })
      .click();
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await form.getByLabel("Threshold (%)", { exact: true }).fill("4");
    await pool.query(
      "UPDATE data_alert_rules SET version=version+1,configuration=jsonb_set(configuration,'{threshold}','0.06') WHERE id=$1",
      [rule.id],
    );
    await form.getByRole("button", { name: "Save rule", exact: true }).click();
    await expect(form.getByRole("alert")).toContainText(
      "The configuration changed",
    );
    await expect(form.getByLabel("Threshold (%)", { exact: true })).toHaveValue(
      "4",
    );
    await form
      .getByRole("button", { name: "Reload rule", exact: true })
      .click();
    await expect(form.getByLabel("Threshold (%)", { exact: true })).toHaveValue(
      "6",
    );
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(row).toContainText("6");
    await row.getByRole("button", { name: "Duplicate", exact: true }).click();
    await form.getByLabel("Rule name", { exact: true }).fill("Copia de clases");
    await form.getByRole("button", { name: "Save rule", exact: true }).click();
    const copy = rulesTable
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name: /^Copia de clases/ }) });
    await copy.getByRole("button", { name: "Delete", exact: true }).click();
    await region
      .getByRole("button", { name: "Confirm deletion", exact: true })
      .click();
    await expect(copy).toHaveCount(0);
    await region
      .getByRole("checkbox", { name: "Anomaly detector", exact: true })
      .check();
    await region
      .getByRole("button", { name: "Save detector", exact: true })
      .click();
    await expect(
      region.getByText("Detector enabled", { exact: true }),
    ).toBeVisible();
    await expect(region).toContainText("Warming up");
    await expect(
      region.getByRole("button", { name: "Save detector", exact: true }),
    ).toBeDisabled();
    await pool.query(
      "UPDATE data_anomaly_settings SET unknown_outcomes_pending=true WHERE tenant_id=$1",
      [env],
    );
    await region
      .getByRole("button", { name: "Refresh alerts", exact: true })
      .click();
    await expect(
      region.getByText(/Partial coverage: views with unknown outcomes/),
    ).toBeVisible();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await pool.query(
      "UPDATE memberships SET role='viewer' WHERE organization_id=$1 AND user_id=$2",
      [org, user],
    );
    await login();
    await expect(
      region.getByRole("button", { name: "Create rule", exact: true }),
    ).toHaveCount(0);
    await expect(
      region.getByRole("checkbox", {
        name: "Anomaly detector",
        exact: true,
      }),
    ).toBeDisabled();
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    await page.getByRole("button", { name: "Alerts", exact: true }).click();
    await expect(
      region.getByText("There are no rules yet.", { exact: true }),
    ).toBeVisible();
    await expect(
      region.getByRole("cell", { name: /^Buffer de clases/ }),
    ).toHaveCount(0);
  } finally {
    finishPost();
    finishLoad();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [env, empty],
    ]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});
