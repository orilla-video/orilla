import { test, expect, type Page } from "@playwright/test";
import { Pool } from "pg";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
const previous = { ...process.env },
  database = "notification_browser_" + randomUUID().replaceAll("-", ""),
  org = randomUUID(),
  env = randomUUID(),
  empty = randomUUID(),
  user = randomUUID(),
  session = randomBytes(32).toString("base64url");
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../../apps/api/src/app.js").buildApp>>,
  created = false;
test.beforeAll(async () => {
  const local = JSON.parse(await readFile(".local/runtime.json", "utf8")),
    uri = new URL(previous.DATABASE_URL ?? local.DATABASE_URL);
  admin = new Pool({ connectionString: uri.href, max: 1 });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  process.env.NOTIFICATION_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  Object.assign(process.env, {
    SMTP_HOST: "127.0.0.1",
    SMTP_FROM: "notifications@orilla.example.test",
    SMTP_PORT: "1025",
    SMTP_TLS_MODE: "local",
    SMTP_USER: "",
    SMTP_PASSWORD: "",
  });
  ({ pool } = await import("../../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  const { digest, csrfFor } = await import(
    "../../apps/api/src/modules/identity/session.js"
  );
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Notification browser')",
    [org],
  );
  for (const [id, name] of [
    [env, "Principal"],
    [empty, "Secundario"],
  ]) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [id, name]);
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
      [id, org, name],
    );
  }
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Operador','fixture')",
    [user, user + "@notifications.example.test"],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'member')",
    [org, user],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [digest(session), user, digest(csrfFor(session))],
  );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [randomUUID(), env, randomUUID()],
  );
  app = await (await import("../../apps/api/src/app.js")).buildApp();
  await app.listen({ host: "127.0.0.1", port: 4321 });
});
test.afterAll(async () => {
  try {
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database}`);
  } finally {
    await admin?.end();
    for (const k of Object.keys(process.env))
      if (!(k in previous)) delete process.env[k];
    Object.assign(process.env, previous);
  }
});
async function capture(page: Page, state: string) {
  if (process.env.CAPTURE_NOTIFICATIONS !== "1") return;
  await mkdir("apps/web/.impeccable/review", { recursive: true });
  for (const [size, width] of [
    ["desktop", 1440],
    ["mobile", 390],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      for (
        let y = 0;
        y < document.documentElement.scrollHeight;
        y += innerHeight
      ) {
        scrollTo(0, y);
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
      }
      scrollTo(0, 0);
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      );
    });
    const path = `apps/web/.impeccable/review/incident-notifications-${state}-${size}`;
    await page.screenshot({
      path: path + ".png",
      fullPage: true,
      animations: "disabled",
    });
    const metadata = await page.evaluate(() => ({
      viewportWidth: innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      scrollY,
      font: getComputedStyle(document.body).fontFamily,
    }));
    expect(metadata.documentWidth).toBe(metadata.viewportWidth);
    await writeFile(path + ".json", JSON.stringify(metadata, null, 2) + "\n");
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}
test("operator manages channels with lost ACK, conflict recovery, scoped drafts and redacted history; reader cannot mutate", async ({
  page,
}) => {
  page.setDefaultTimeout(7000);
  test.setTimeout(60000);
  await page.context().addCookies([
    {
      name: "orilla_session",
      value: session,
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  const alerts = async () => {
    await page.getByRole("link", { name: "Analytics", exact: true }).click();
    await page.getByRole("button", { name: "Alerts", exact: true }).click();
  };
  await page.goto("/");
  await alerts();
  const region = page.getByRole("region", {
    name: "Notification channels",
    exact: true,
  });
  await expect(
    region.getByRole("button", { name: "Create channel", exact: true }),
  ).toBeVisible();
  await region
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  let form = region.getByRole("form", {
    name: "Configure channel",
    exact: true,
  });
  await form
    .getByRole("combobox", { name: "Service", exact: true })
    .selectOption("pagerduty");
  await form
    .getByLabel("Channel name", { exact: true })
    .fill("Guardia de video");
  await form
    .getByRole("combobox", { name: "Incident types", exact: true })
    .selectOption("threshold");
  await capture(page, "editor");
  await form
    .getByLabel("Channel destination", { exact: true })
    .fill("a".repeat(32));
  let lost = false;
  await page.route("**/v1/data/notification-channels", async (route) => {
    if (route.request().method() === "POST" && !lost) {
      lost = true;
      await route.fetch();
      await route.fulfill({
        status: 503,
        json: { message: "Lost acknowledgement fixture" },
      });
    } else await route.continue();
  });
  await form.getByRole("button", { name: "Save channel", exact: true }).click();
  await expect(form.getByRole("alert")).toBeVisible();
  await expect(form.getByLabel("Channel name", { exact: true })).toHaveValue(
    "Guardia de video",
  );
  await form.getByRole("button", { name: "Save channel", exact: true }).click();
  await expect(form).toHaveCount(0);
  await page.unroute("**/v1/data/notification-channels");
  const channels = (
    await pool.query(
      "SELECT * FROM data_notification_channels WHERE tenant_id=$1",
      [env],
    )
  ).rows;
  expect(channels).toHaveLength(1);
  const channel = channels[0];
  let row = region.getByRole("row").filter({ hasText: "Guardia de video" });
  await expect(row).toContainText("PagerDuty");
  await capture(page, "list");
  await row.getByRole("button", { name: "Edit channel", exact: true }).click();
  form = region.getByRole("form", { name: "Configure channel", exact: true });
  await expect(
    form.getByLabel("Channel destination", { exact: true }),
  ).toHaveValue("");
  await form.getByLabel("Channel name", { exact: true }).fill("Turno nuevo");
  await pool.query(
    "UPDATE data_notification_channels SET version=2,name='Cambio remoto' WHERE id=$1",
    [channel.id],
  );
  await form.getByRole("button", { name: "Save channel", exact: true }).click();
  await expect(form.getByRole("alert")).toBeVisible();
  await expect(form.getByLabel("Channel name", { exact: true })).toHaveValue(
    "Turno nuevo",
  );
  await form
    .getByRole("button", { name: "Load current version", exact: true })
    .click();
  await expect(form).toContainText("Review your draft");
  await form.getByRole("button", { name: "Save channel", exact: true }).click();
  await expect(form).toHaveCount(0);
  row = region.getByRole("row").filter({ hasText: "Turno nuevo" });
  await row.getByRole("button", { name: "Pause channel", exact: true }).click();
  await expect(row).toContainText("Paused");
  await row
    .getByRole("button", { name: "Resume channel", exact: true })
    .click();
  await expect(row).toContainText("Active");
  const { transaction } = await import(
      "../../packages/core/infrastructure/db.js"
    ),
    { recordAlertTransition } = await import(
      "../../apps/api/src/modules/analytics/alert-transitions.js"
    ),
    { dispatchIncidentNotification } = await import(
      "../../packages/core/notifications/incident-notifications.js"
    );
  const now = Date.now();
  await transaction((db) =>
    recordAlertTransition(db, {
      tenantId: env,
      ruleId: randomUUID(),
      ruleVersion: 1,
      configuration: {
        name: "Incident de prueba",
        metric: "current-concurrent-viewers",
        direction: "above",
        threshold: 1,
        interval_seconds: 30,
        minimum_concurrent_viewers: 0,
        cooldown_seconds: 0,
        severity: "alert",
        filters: [],
        webhook_endpoint_ids: [],
      },
      transition: {
        type: "opened",
        startedAt: now,
        detectedAt: now,
        resolvedAt: null,
        value: 2,
        peakValue: 2,
      },
      sample: {
        at: now,
        value: 2,
        concurrentViewers: 2,
        averageConcurrentViewers: 2,
        populationSize: 2,
      },
      processedAt: now,
    }),
  );
  await dispatchIncidentNotification(async () => ({ status: 202 }));
  await page
    .getByRole("button", { name: "Refresh alerts", exact: true })
    .click();
  await page
    .getByRole("button", {
      name: "View incident Incident de prueba",
      exact: true,
    })
    .click();
  const history = page.getByRole("region", {
    name: "Incident details",
    exact: true,
  });
  await expect(history).toContainText("Accepted by provider");
  await expect(history).toContainText("Turno nuevo");
  await expect(history).not.toContainText("a".repeat(32));
  await row
    .getByRole("button", { name: "Delete channel", exact: true })
    .click();
  await region
    .getByRole("button", {
      name: "Cancel channel deletion",
      exact: true,
    })
    .click();
  await expect(row).toBeVisible();
  await region
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  form = region.getByRole("form", { name: "Configure channel", exact: true });
  await form
    .getByLabel("Channel name", { exact: true })
    .fill("Borrador privado");
  await form
    .getByLabel("Channel destination", { exact: true })
    .fill("b".repeat(32));
  await page.getByLabel("Environment", { exact: true }).selectOption(empty);
  await page.getByRole("button", { name: "Alerts", exact: true }).click();
  await expect(region.getByRole("form")).toHaveCount(0);
  await expect(region).not.toContainText("Borrador privado");
  await pool.query(
    "UPDATE memberships SET role='viewer' WHERE organization_id=$1 AND user_id=$2",
    [org, user],
  );
  await page.reload();
  await page.getByLabel("Environment", { exact: true }).selectOption(env);
  await alerts();
  await expect(region).toContainText("Turno nuevo");
  await expect(
    region.getByRole("button", { name: "Create channel", exact: true }),
  ).toHaveCount(0);
  await expect(
    region.getByRole("button", { name: "Edit channel", exact: true }),
  ).toHaveCount(0);
  await pool.query(
    "UPDATE memberships SET role='member' WHERE organization_id=$1 AND user_id=$2",
    [org, user],
  );
  const { config } = await import(
    "../../packages/core/infrastructure/config.js"
  );
  const savedKey = config.notificationEncryptionKey,
    savedSmtp = config.smtp;
  try {
    config.notificationEncryptionKey = "";
    config.smtp = null;
    await page.reload();
    await alerts();
    await expect(region).toContainText(
      "An administrator must configure notification encryption",
    );
    await expect(region).toContainText("Email unavailable");
    await expect(
      region.getByRole("button", { name: "Create channel", exact: true }),
    ).toBeDisabled();
    await region
      .getByRole("row")
      .filter({ hasText: "Turno nuevo" })
      .getByRole("button", { name: "Pause channel", exact: true })
      .click();
    await expect(
      region.getByRole("row").filter({ hasText: "Turno nuevo" }),
    ).toContainText("Paused");
    await region
      .getByRole("row")
      .filter({ hasText: "Turno nuevo" })
      .getByRole("button", { name: "Delete channel", exact: true })
      .click();
    await region
      .getByRole("button", {
        name: "Confirm channel deletion",
        exact: true,
      })
      .click();
    await expect(region).toContainText("There are no channels configured.");
    expect(
      (
        await pool.query(
          "SELECT deleted_at FROM data_notification_channels WHERE id=$1",
          [channel.id],
        )
      ).rows[0].deleted_at,
    ).not.toBeNull();
  } finally {
    config.notificationEncryptionKey = savedKey;
    config.smtp = savedSmtp;
  }
});
