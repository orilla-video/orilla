import { selectAnalyticsView } from "./fixtures/analytics-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { ingestData } from "../../apps/api/src/modules/analytics/ingest.js";

test("analytics is discoverable in the dashboard and exposes activation, retry and read-only states", async ({
  page,
  browser,
}) => {
  page.setDefaultTimeout(7000);
  const org = randomUUID(),
    env = randomUUID(),
    admin = randomUUID(),
    reader = randomUUID(),
    assetId = randomUUID(),
    email = `analytics-${randomUUID()}@example.test`,
    readerEmail = `analytics-reader-${randomUUID()}@example.test`,
    password = "Analytics fixture 123!";
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Analytics browser')",
    [org],
  );
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Analytics browser')",
    [env],
  );
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Desarrollo')",
    [env, org],
  );
  for (const [id, address, role] of [
    [admin, email, "admin"],
    [reader, readerEmail, "viewer"],
  ]) {
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
      [id, address, "Operador", await hashPassword(password)],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
      [org, id, role],
    );
  }
  const capture = async (state: string) => {
    if (
      process.env.CAPTURE_ANALYTICS_UI !== "1" ||
      (process.env.CAPTURE_ANALYTICS_STATE &&
        process.env.CAPTURE_ANALYTICS_STATE !== state)
    )
      return;
    const root = "apps/web/.impeccable/review";
    await mkdir(root, { recursive: true });
    for (const [device, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.scrollTo(0, 0);
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      });
      const metrics = await page.evaluate(() => ({
        viewport: innerWidth,
        document: document.documentElement.scrollWidth,
        scrollY,
        font: getComputedStyle(document.querySelector("h1")!).fontFamily,
      }));
      if (metrics.document > width)
        console.log(
          "Overflow",
          await page.evaluate(() =>
            Array.from(document.querySelectorAll(".analytics-page *"))
              .filter(
                (node) => node.getBoundingClientRect().right > innerWidth + 1,
              )
              .slice(0, 15)
              .map((node) => ({
                tag: node.tagName,
                class: node.className,
                right: node.getBoundingClientRect().right,
                width: node.getBoundingClientRect().width,
                overflow: getComputedStyle(node).overflowX,
              })),
          ),
        );
      expect(metrics.scrollY).toBe(0);
      await page.screenshot({
        path: `${root}/analytics-${state}-${device}.png`,
        fullPage: true,
      });
      await writeFile(
        `${root}/analytics-${state}-${device}.json`,
        JSON.stringify(metrics),
      );
      expect(metrics.document).toBeLessThanOrEqual(width);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const login = async (target: typeof page, address: string) => {
    await target.goto("/");
    await target.getByLabel("Email address", { exact: true }).fill(address);
    await target.getByLabel("Password", { exact: true }).fill(password);
    await target.getByRole("button", { name: "Sign in", exact: true }).click();
    await target.getByRole("link", { name: "Analytics", exact: true }).click();
  };
  try {
    await login(page, email);
    await expect(
      page.getByRole("heading", { name: "Analytics", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Enable analytics", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Enable analytics", exact: true })
      .click();
    await expect(
      page.getByText("There are no views yet", { exact: true }),
    ).toBeVisible();
    await capture("empty");
    await selectAnalyticsView(page, "Analytics settings");
    await expect(
      page.getByLabel("Public key for Website", { exact: true }),
    ).toHaveValue(/^orilla_data_/);
    await capture("configuration");
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
      }),
    );
    await page
      .getByRole("button", { name: "Copy public key", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText("Could not copy");
    await page
      .getByRole("button", { name: "Back to overview", exact: true })
      .click();
    await page.route("**/v1/data/video-views?*", (route) =>
      route.fulfill({
        status: 503,
        json: { message: "Could not load analytics." },
      }),
    );
    await page
      .getByRole("button", { name: "Refresh analytics", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText("Could not load");
    await page.unroute("**/v1/data/video-views?*");
    await page
      .getByRole("button", { name: "Retry analytics", exact: true })
      .click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    const key = (
      await pool.query(
        "SELECT collection_key FROM data_collection_keys WHERE tenant_id=$1",
        [env],
      )
    ).rows[0].collection_key;
    const now = Date.now();
    for (const [id, title, fatal] of [
      ["clase", "Clase de prueba", true],
      ["entrevista", "Entrevista de prueba", false],
    ] as const) {
      const common = {
        env_key: key,
        view_id: randomUUID(),
        video_id: id,
        video_title: title,
        view_start: now - 3000,
        view_time_to_first_frame: 100,
      };
      await ingestData({
        metadata: { transmission_timestamp: now },
        events: [
          {
            ...common,
            event: "playing",
            view_sequence_number: 1,
            viewer_time: now - 2000,
            view_playing_time_ms_cumulative: 0,
          },
          {
            ...common,
            event: fatal ? "error" : "viewend",
            view_sequence_number: 2,
            viewer_time: now,
            view_playing_time_ms_cumulative: 1000,
            ...(fatal
              ? {
                  player_error_code: 42,
                  player_error_severity: "fatal",
                  player_error_message: "Fallo de prueba",
                }
              : {}),
          },
        ],
      });
    }
    await pool.query(
      "UPDATE data_views SET finalized_at=now(),correction_deadline_at=now()+interval '60 minutes' WHERE tenant_id=$1",
      [env],
    );
    await page
      .getByRole("button", { name: "Refresh analytics", exact: true })
      .click();
    await selectAnalyticsView(page, "Views");
    await expect(page.getByRole("table").getByRole("row")).toHaveCount(3);
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("clase");
    await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
    await expect(page.getByRole("table")).toContainText("Clase de prueba");
    await expect(page.getByRole("table")).not.toContainText(
      "Entrevista de prueba",
    );
    await selectAnalyticsView(page, "Playback errors");
    await expect(
      page.getByText("Fallo de prueba", { exact: true }),
    ).toBeVisible();
    await selectAnalyticsView(page, "Views");
    await page
      .getByRole("button", {
        name: "View playback for Clase de prueba",
        exact: true,
      })
      .click();
    await expect(
      page.getByRole("heading", {
        name: "Playback details",
        exact: true,
      }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Close playback", exact: true })
      .click();
    const monitor = page.waitForRequest(
      (req) =>
        new URL(req.url()).pathname.endsWith(
          "/current-concurrent-viewers/timeseries",
        ) &&
        new URL(req.url()).searchParams.get("filters[]") ===
          "video_id:entrevista",
    );
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("entrevista");
    await monitor;
    await expect(page.getByRole("table")).toContainText("Entrevista de prueba");
    await expect(page.getByRole("table")).not.toContainText("Clase de prueba");
    await selectAnalyticsView(page, "Playback errors");
    await expect(
      page.getByText("There are no errors recorded in this period.", {
        exact: true,
      }),
    ).toBeVisible();
    await selectAnalyticsView(page, "Overview");
    await expect(
      page.locator(".analytics-statistics").getByText("1", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("");
    await selectAnalyticsView(page, "Views");
    await expect(page.getByRole("table").getByRole("row")).toHaveCount(3);
    await selectAnalyticsView(page, "Overview");
    await capture("data");
    await page.getByText("View interval data", { exact: true }).click();
    await expect(
      page.getByRole("table", {
        name: "Views per interval",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("table", {
          name: "Views per interval",
          exact: true,
        })
        .getByRole("cell", { name: "2", exact: true }),
    ).toHaveCount(1);
    await page.getByText("View interval data", { exact: true }).click();
    await pool.query(
      "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Video sin vistas','fixture.mp4','uploading',$4,100)",
      [assetId, env, randomUUID(), "analytics-fixture/" + assetId],
    );
    await page.reload();
    await page.getByRole("link", { name: "Library", exact: true }).click();
    await page.getByRole("button", { name: /Video sin vistas/ }).click();
    await page
      .getByRole("button", {
        name: "View analytics for this video",
        exact: true,
      })
      .click();
    await expect(
      page.getByRole("combobox", { name: "Video", exact: true }),
    ).toHaveValue(assetId);
    await expect(
      page.getByRole("heading", {
        name: "No views for this video in this period",
        exact: true,
      }),
    ).toBeVisible();
    for (const [title, severity, business, gap] of [
      ["Start fallido", "fatal", false, false],
      ["Warning sin fallo", "warning", false, false],
      ["Excepción esperada", "fatal", true, false],
      ["Session incomplete", "fatal", false, true],
    ] as const) {
      const common = {
        env_key: key,
        view_id: randomUUID(),
        video_id: title,
        video_title: title,
        view_start: now - 3000,
      };
      await ingestData({
        metadata: { transmission_timestamp: Date.now() },
        events: [
          {
            ...common,
            event: "play",
            view_sequence_number: 1,
            viewer_time: now - 3000,
          },
          ...(!gap
            ? [
                {
                  ...common,
                  event: "error",
                  view_sequence_number: 2,
                  viewer_time: now - 2000,
                  player_error_code: 42,
                  player_error_severity: severity,
                  player_error_business_exception: business,
                },
              ]
            : []),
          {
            ...common,
            event: "viewend",
            view_sequence_number: 3,
            viewer_time: now - 1000,
          },
        ],
      });
    }
    await pool.query(
      "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1",
      [env],
    );
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("");
    await page
      .getByRole("button", { name: "Refresh analytics", exact: true })
      .click();
    await selectAnalyticsView(page, "Views");
    const result = (title: string) =>
      page
        .getByRole("table")
        .getByRole("row")
        .filter({ has: page.getByText(title, { exact: true }) });
    await expect(result("Start fallido")).toContainText("Startup error");
    await expect(result("Warning sin fallo")).toContainText(
      "No failure recorded",
    );
    await expect(result("Excepción esperada")).toContainText(
      "No failure recorded",
    );
    await expect(result("Session incomplete")).toContainText("Incomplete data");
    const context = await browser.newContext(),
      readerPage = await context.newPage();
    await login(readerPage, readerEmail);
    await selectAnalyticsView(readerPage, "Analytics settings");
    await expect(
      readerPage.getByRole("button", { name: /Revoke/ }),
    ).toHaveCount(0);
    await expect(
      readerPage.getByRole("button", {
        name: "Create public key",
        exact: true,
      }),
    ).toHaveCount(0);
    await context.close();
  } finally {
    await pool.query("DELETE FROM assets WHERE id=$1", [assetId]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [env]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=ANY($1::uuid[])", [
      [admin, reader],
    ]);
  }
});
