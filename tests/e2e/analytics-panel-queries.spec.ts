import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import {
  digest,
  csrfFor,
} from "../../apps/api/src/modules/identity/session.js";
import { randomBytes, randomUUID } from "node:crypto";
import { selectMainNavigation } from "./fixtures/library-navigation";
import { selectAnalyticsView } from "./fixtures/analytics-navigation";
import { panelConfig } from "../helpers/analytics-panel-fixture";
import type {
  DataAnomalySettings,
  DataNotificationChannelsResponse,
} from "../../packages/sdk/src/data-alerts";
const organization = randomUUID(),
  user = randomUUID();
const fixture = {
  environment: randomUUID(),
  otherEnvironment: randomUUID(),
  token: randomBytes(32).toString("base64url"),
};
test.beforeAll(async () => {
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Panel queries')",
    [organization],
  );
  for (const [id, label] of [
    [fixture.environment, "Primary"],
    [fixture.otherEnvironment, "Secondary"],
  ]) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [id, label]);
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
      [id, organization, label],
    );
  }
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Panel editor','synthetic')",
    [user, user + "@panel.example.test"],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",
    [organization, user],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [digest(fixture.token), user, digest(csrfFor(fixture.token))],
  );
});
test.afterAll(async () => {
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [fixture.environment, fixture.otherEnvironment],
  ]);
  await pool.query("DELETE FROM organizations WHERE id=$1", [organization]);
  await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
});
test.setTimeout(35000);
async function login(page: Page) {
  page.on("pageerror", (error) => {
    throw error;
  });
  await page.context().addCookies([
    {
      name: "orilla_session",
      value: fixture.token,
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  const session = await (await page.request.get("/dashboard/session")).json();
  const headers = {
    origin: "http://127.0.0.1:5178",
    "x-csrf-token": session.csrf,
  };
  const path = `/dashboard/environments/${fixture.environment}/analytics-presets`;
  const bundle = await (await page.request.get(path)).json();
  for (const view of bundle.data)
    await page.request.delete(path + "/" + view.id, {
      headers,
      data: { version: view.version },
    });
  await page.request.put(
    `/dashboard/environments/${fixture.environment}/analytics-preferences`,
    {
      headers,
      data: {
        time_zone: "local",
        active_preset_id: null,
        version: bundle.preference.version,
      },
    },
  );
  await page.route("**/v1/**", async (route) => {
    const u = new URL(route.request().url()),
      p = u.pathname;
    let data: unknown = [];
    const extra: Record<string, unknown> = {};
    if (p.endsWith("/collection-keys"))
      data = [
        {
          id: "fixture",
          name: "Fixture",
          collection_key: "synthetic-public",
          revoked_at: null,
        },
      ];
    else if (p.includes("/subview-metrics/")) {
      if (p.endsWith("/dimensions"))
        data = {
          view: ["video_id", "browser"],
          subview: p.includes("/rendition/")
            ? ["video_source_codec"]
            : ["player_playback_mode"],
        };
      else if (p.includes("/dimensions/"))
        data = [
          {
            value: "Chrome",
            playing_time: 0,
            orilla: { display_value: "Chrome", is_missing: false },
          },
          {
            value: "__empty__",
            playing_time: 0,
            orilla: { display_value: null, is_missing: true },
          },
          {
            value: "\\__empty__",
            playing_time: 0,
            orilla: { display_value: "__empty__", is_missing: false },
          },
        ];
      else {
        Object.assign(extra, {
          orilla: {
            algorithm: "orilla.subview-counters.v1",
            status: "ready",
            coverage: {
              selected_views: 0,
              eligible_views: 0,
              usable_views: 0,
              excluded_views: 0,
              unplaced_views: 0,
              unknown_group_ms: 0,
            },
            overall_ms: 0,
            breakdown: [],
          },
          meta: {
            group_by: u.searchParams.getAll("group_by[]"),
            complete_through: new Date().toISOString(),
          },
        });
      }
    } else if (p.includes("/engagement/") && p.endsWith("/heatmap")) {
      data = {
        heatmap: Array.from({ length: 10 }, (_, i) => (i === 4 ? 2 : 0.5)),
      };
      Object.assign(extra, {
        orilla: {
          algorithm: "orilla.playback-ranges.v1",
          status: "ready",
          duration_ms: 4000,
          selected_views: 6,
          eligible_views: 6,
          excluded_views: 0,
          retention: Array(10).fill(0.5),
        },
      });
    } else if (p.endsWith("/insights"))
      Object.assign(extra, {
        orilla: {
          baseline: null,
          coverage: { selected_views: 0, valid_metric_views: 0 },
        },
        meta: { unit: "ms", aggregation: "view_start" },
      });
    else if (p.includes("/metrics/") && p.endsWith("/overall"))
      data = { value: 0 };
    else if (p.endsWith("/dimensions/video_id"))
      data = [{ value: "sample", display_value: "Sample video" }];
    else if (p.includes("/dimensions/")) data = [{ value: "Chrome" }];
    else if (p.endsWith("/anomaly-settings"))
      data = {
        enabled: false,
        version: 1,
        algorithm: "orilla.failure-buckets.v1",
        webhook_endpoint_ids: [],
        evaluated_at: null,
        evaluation_error: null,
        has_more: false,
        unknown_outcomes_pending: false,
        consumed_views: "0",
        skipped_title_views: "0",
        title_capacity_exceeded: false,
        streams_truncated: false,
        streams: [],
        policies: {},
      } satisfies DataAnomalySettings;
    else if (p.endsWith("/notification-channels")) {
      const response = {
        data: [],
        capabilities: {
          encryption_configured: false,
          smtp_configured: false,
          max_channels: 50,
        },
      } satisfies DataNotificationChannelsResponse;
      return route.fulfill({ json: response });
    }
    return route.fulfill({
      json: {
        data,
        total_row_count: Array.isArray(data) ? data.length : 1,
        timeframe: [1, 2],
        ...extra,
      },
    });
  });
  await page.goto("/");
  await page
    .getByRole("combobox", { name: "Environment", exact: true })
    .selectOption(fixture.environment);
  await selectMainNavigation(page, "Analytics");
  await expect(
    page.getByRole("button", { name: "Saved views", exact: true }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Saved views", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "Saved view", exact: true }),
  ).toBeEnabled();
  return { headers, path };
}
const saved = (p: Page) =>
  p.getByRole("region", { name: "Saved views", exact: true });
async function createView(page: Page, name: string) {
  await saved(page)
    .getByRole("button", { name: "New view", exact: true })
    .click();
  await page.getByLabel("View name", { exact: true }).fill(name);
  const response = page.waitForResponse(
    (r) =>
      r.url().includes("/analytics-presets") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  const result = await (await response).json();
  await expect(page.getByText("View saved.", { exact: true })).toBeVisible();
  await expect(
    saved(page).getByRole("combobox", { name: "Saved view", exact: true }),
  ).toBeEnabled();
  return result;
}
test("saves actual panel controls and restores the query after a full reload", async ({
  page,
}) => {
  await login(page);
  await page
    .getByRole("button", { name: "Compare metrics", exact: true })
    .click();
  await page
    .getByRole("combobox", { name: "Insights metric", exact: true })
    .selectOption("playing_time");
  await page
    .getByRole("combobox", { name: "Measurement", exact: true })
    .selectOption("avg");
  await page
    .getByRole("combobox", { name: "Group B", exact: true })
    .selectOption('["Chrome"]');
  const created = await createView(page, "Panel query " + randomUUID());
  expect(created.config.version).toBe(2);
  expect(created.config.queries.analysis).toEqual({
    metric: "playing_time",
    measurement: "avg",
    comparison: { dimension: "browser", a: "all", b: '["Chrome"]' },
  });
  await page.reload();
  await expect(
    page.getByRole("combobox", { name: "Insights metric", exact: true }),
  ).toHaveValue("playing_time");
  await expect(
    page.getByRole("combobox", { name: "Measurement", exact: true }),
  ).toHaveValue("avg");
  await expect(
    page.getByRole("combobox", { name: "Group B", exact: true }),
  ).toHaveValue('["Chrome"]');
  await page.getByRole("button", { name: "Saved views", exact: true }).click();
  await expect(saved(page)).not.toContainText("Unsaved changes.");
  await page
    .getByRole("combobox", { name: "Measurement", exact: true })
    .selectOption("median");
  await expect(saved(page)).toContainText("Unsaved changes.");
});
async function storedView(
  page: Page,
  connection: { headers: Record<string, string>; path: string },
  name: string,
  config: ReturnType<typeof panelConfig>,
) {
  const response = await page.request.post(connection.path, {
    headers: connection.headers,
    data: { id: randomUUID(), name, visibility: "personal", config },
  });
  expect(response.status(), await response.text()).toBe(201);
  return await response.json();
}
async function refreshViews(page: Page) {
  await saved(page)
    .getByRole("button", { name: "Refresh saved views", exact: true })
    .click();
  await expect(
    saved(page).getByRole("combobox", { name: "Saved view", exact: true }),
  ).toBeEnabled();
}
async function chooseView(page: Page, id: string) {
  const response = page.waitForResponse(
    (r) =>
      r.url().includes("analytics-preferences") &&
      r.request().method() === "PUT",
  );
  await saved(page)
    .getByRole("combobox", { name: "Saved view", exact: true })
    .selectOption(id);
  await response;
  await expect(
    saved(page).getByRole("combobox", { name: "Saved view", exact: true }),
  ).toBeEnabled();
}
test("restores quality comparisons, engagement, annotation scope and incident filters without saving results", async ({
  page,
}) => {
  await login(page);
  await page
    .getByRole("combobox", { name: "Video", exact: true })
    .selectOption("sample");
  await selectAnalyticsView(page, "Engagement map");
  await page
    .getByRole("combobox", { name: "Map measurement", exact: true })
    .selectOption("retention");
  await page
    .getByRole("combobox", { name: "Show highlights", exact: true })
    .selectOption("asc");
  await selectAnalyticsView(page, "Quality and mode");
  await page
    .getByRole("combobox", { name: "Group quality by", exact: true })
    .selectOption("codec");
  await page
    .getByRole("combobox", { name: "Intervals", exact: true })
    .selectOption("day");
  await page
    .getByRole("button", { name: "Compare values", exact: true })
    .click();
  await page
    .getByRole("combobox", { name: "Comparison dimension", exact: true })
    .selectOption("browser");
  await page
    .getByRole("checkbox", { name: "Compare No data (missing)", exact: true })
    .check();
  await page
    .getByRole("checkbox", { name: 'Compare "__empty__"', exact: true })
    .check();
  await page
    .getByRole("textbox", { name: "Search values", exact: true })
    .fill("Chrome");
  await page
    .getByRole("button", { name: "Search values", exact: true })
    .click();
  await selectAnalyticsView(page, "Annotations");
  await page
    .getByRole("combobox", { name: "Show annotations", exact: true })
    .selectOption("all");
  await selectAnalyticsView(page, "Alerts");
  await page
    .getByRole("combobox", { name: "Show incidents", exact: true })
    .selectOption("closed");
  const created = await createView(page, "All tools " + randomUUID());
  expect(created.config.queries.engagement).toEqual({
    measure: "retention",
    direction: "asc",
  });
  expect(created.config.queries.subviews).toEqual({
    type: "rendition",
    group: "codec",
    granularity: "day",
    compareOpen: true,
    comparison: {
      dimension: "browser",
      search: "Chrome",
      values: ["__empty__", "\\__empty__"],
    },
  });
  expect(created.config.queries.annotations.mode).toBe("all");
  expect(created.config.queries.alerts.status).toBe("closed");
  await page.reload();
  await selectAnalyticsView(page, "Quality and mode");
  await expect(
    page.getByRole("combobox", { name: "Group quality by", exact: true }),
  ).toHaveValue("codec");
  await expect(
    page.getByRole("combobox", { name: "Intervals", exact: true }),
  ).toHaveValue("day");
  await expect(
    page.getByRole("textbox", { name: "Search values", exact: true }),
  ).toHaveValue("Chrome");
  await expect(
    page.getByText("2 of 4 values selected.", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Comparison applied", exact: true }),
  ).toHaveCount(0);
  await selectAnalyticsView(page, "Engagement map");
  await expect(
    page.getByRole("combobox", { name: "Map measurement", exact: true }),
  ).toHaveValue("retention");
  await expect(
    page.getByRole("combobox", { name: "Show highlights", exact: true }),
  ).toHaveValue("asc");
  await selectAnalyticsView(page, "Annotations");
  await expect(
    page.getByRole("combobox", { name: "Show annotations", exact: true }),
  ).toHaveValue("all");
  await selectAnalyticsView(page, "Alerts");
  await expect(
    page.getByRole("combobox", { name: "Show incidents", exact: true }),
  ).toHaveValue("closed");
});
test("loads a legacy saved view without phantom changes and upgrades only on an explicit save", async ({
  page,
}) => {
  const connection = await login(page),
    v = panelConfig();
  const { queries, ...legacy } = v;
  legacy.version = 1;
  legacy.panels = ["analysis"];
  const response = await page.request.post(connection.path, {
    headers: connection.headers,
    data: {
      id: randomUUID(),
      name: "Legacy " + randomUUID(),
      visibility: "personal",
      config: legacy,
    },
  });
  expect(response.status()).toBe(201);
  const old = await response.json();
  await refreshViews(page);
  await chooseView(page, old.id);
  await expect(
    page.getByRole("combobox", { name: "Insights metric", exact: true }),
  ).toHaveValue("video_startup_time");
  await expect(saved(page)).not.toContainText("Unsaved changes.");
  await page
    .getByRole("combobox", { name: "Group B", exact: true })
    .selectOption('["Chrome"]');
  await expect(saved(page)).toContainText("Unsaved changes.");
  const changed = page.waitForResponse(
    (r) =>
      r.url().endsWith("/analytics-presets/" + old.id) &&
      r.request().method() === "PUT",
  );
  await saved(page)
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  expect((await (await changed).json()).config.version).toBe(2);
});
test("keeps an annotation edit local while restoring another saved query in its mounted panel", async ({
  page,
}) => {
  const connection = await login(page),
    a = panelConfig(),
    b = panelConfig();
  a.panels = ["annotations"];
  b.panels = ["annotations"];
  b.queries.annotations.mode = "all";
  const first = await storedView(page, connection, "Current annotations", a),
    second = await storedView(page, connection, "All annotations", b);
  await refreshViews(page);
  await chooseView(page, first.id);
  await page
    .getByRole("button", { name: "Create annotation", exact: true })
    .click();
  const note = page.getByRole("textbox", { name: "Note", exact: true });
  await note.fill("Unsaved annotation must stay local");
  await chooseView(page, second.id);
  await expect(
    page.getByRole("combobox", { name: "Show annotations", exact: true }),
  ).toHaveValue("all");
  await expect(note).toHaveValue("Unsaved annotation must stay local");
  await expect(saved(page)).not.toContainText("Unsaved changes.");
  const bundle = await (await page.request.get(connection.path)).json();
  expect(JSON.stringify(bundle)).not.toContain(
    "Unsaved annotation must stay local",
  );
});
test("ignores a delayed comparison after restoring a missing cohort outside the catalog", async ({
  page,
}) => {
  const connection = await login(page),
    a = panelConfig(),
    b = panelConfig();
  a.panels = ["analysis"];
  b.panels = ["analysis"];
  a.queries.analysis.comparison.b = '["Chrome"]';
  b.queries.analysis.comparison.b = "[null]";
  b.queries.analysis.metric = "playing_time";
  b.queries.analysis.measurement = "sum";
  const first = await storedView(page, connection, "Compare Chrome", a),
    second = await storedView(page, connection, "Compare missing", b);
  await refreshViews(page);
  await chooseView(page, first.id);
  let release = () => {},
    started = () => {};
  const gate = new Promise<void>((r) => (release = r)),
    arrived = new Promise<void>((r) => (started = r));
  await page.route("**/v1/data/metrics/comparison?*", async (route) => {
    started();
    await gate;
    await route
      .fulfill({ json: { data: [], timeframe: [1, 2] } })
      .catch(() => {});
  });
  try {
    await page
      .getByRole("button", { name: "Compare groups", exact: true })
      .click();
    await arrived;
    const cancelled = page.waitForEvent("requestfailed", {
      predicate: (r) => r.url().includes("/metrics/comparison?"),
    });
    await chooseView(page, second.id);
    await cancelled;
    release();
    await expect(
      page.getByRole("combobox", { name: "Group B", exact: true }),
    ).toHaveValue("[null]");
    await expect(
      page.getByRole("combobox", { name: "Insights metric", exact: true }),
    ).toHaveValue("playing_time");
    await expect(
      page.getByRole("button", { name: "Compare groups", exact: true }),
    ).toBeEnabled();
    await expect(page.locator(".metric-comparison")).not.toContainText(
      "There are no completed views in the selected groups.",
    );
  } finally {
    release();
  }
});
test("retains a changed query draft across a concurrent saved-view edit until explicit replacement", async ({
  page,
}) => {
  const connection = await login(page),
    config = panelConfig();
  config.panels = ["analysis"];
  const old = await storedView(page, connection, "Concurrent queries", config);
  await refreshViews(page);
  await chooseView(page, old.id);
  await page
    .getByRole("combobox", { name: "Measurement", exact: true })
    .selectOption("avg");
  const remote = panelConfig();
  remote.panels = ["analysis"];
  remote.queries.analysis.metric = "playing_time";
  remote.queries.analysis.measurement = "sum";
  const response = await page.request.put(connection.path + "/" + old.id, {
    headers: connection.headers,
    data: {
      name: old.name,
      visibility: old.visibility,
      version: old.version,
      config: remote,
    },
  });
  expect(response.status()).toBe(200);
  await refreshViews(page);
  await expect(
    saved(page).getByRole("button", { name: "Save changes", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("combobox", { name: "Measurement", exact: true }),
  ).toHaveValue("avg");
  await saved(page)
    .getByRole("button", { name: "Keep my draft", exact: true })
    .click();
  const write = page.waitForResponse(
    (r) =>
      r.url().endsWith("/analytics-presets/" + old.id) &&
      r.request().method() === "PUT",
  );
  await saved(page)
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  expect((await (await write).json()).config.queries.analysis).toMatchObject({
    metric: "video_startup_time",
    measurement: "avg",
  });
});
test("does not restore old panel queries after switching environments during a delayed refresh", async ({
  page,
}) => {
  const connection = await login(page),
    config = panelConfig();
  config.panels = ["analysis"];
  config.queries.analysis.metric = "views";
  config.queries.analysis.measurement = "count";
  const old = await storedView(page, connection, "Old environment", config);
  await refreshViews(page);
  await chooseView(page, old.id);
  let release = () => {},
    started = () => {};
  const gate = new Promise<void>((r) => (release = r)),
    arrived = new Promise<void>((r) => (started = r));
  await page.route("**" + connection.path, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    started();
    await gate;
    await route.fulfill({ response }).catch(() => {});
  });
  try {
    await saved(page)
      .getByRole("button", { name: "Refresh saved views", exact: true })
      .click();
    await arrived;
    const cancelled = page.waitForEvent("requestfailed", {
      predicate: (r) => new URL(r.url()).pathname === connection.path,
    });
    await page
      .getByRole("combobox", { name: "Environment", exact: true })
      .selectOption(fixture.otherEnvironment);
    await cancelled;
    await selectAnalyticsView(page, "Compare metrics");
    await expect(
      page.getByRole("combobox", { name: "Insights metric", exact: true }),
    ).toHaveValue("video_startup_time");
    release();
    await expect(
      page.getByRole("combobox", { name: "Insights metric", exact: true }),
    ).toHaveValue("video_startup_time");
    await expect(
      page.getByRole("combobox", { name: "Measurement", exact: true }),
    ).toHaveValue("median");
  } finally {
    release();
  }
});
test("keeps restored literal groups and saved-query help contained on desktop and mobile", async ({
  page,
}) => {
  const connection = await login(page),
    config = panelConfig();
  config.panels = ["analysis"];
  config.queries.analysis.comparison.b = JSON.stringify([
    "Course cohort · " + "Long literal value 日本語 ".repeat(18),
  ]);
  const view = await storedView(
    page,
    connection,
    "Weekly playback review",
    config,
  );
  await refreshViews(page);
  await chooseView(page, view.id);
  await expect(
    page.getByRole("combobox", { name: "Group B", exact: true }),
  ).toHaveValue(config.queries.analysis.comparison.b);
  const root = "apps/web/.impeccable/review/analytics-panel-queries";
  await mkdir(root, { recursive: true });
  for (const [name, width, height] of [
    ["desktop", 1440, 1000],
    ["mobile", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.screenshot({
      path: root + "/" + name + ".png",
      fullPage: true,
      animations: "disabled",
    });
    await expect(
      page.getByRole("combobox", { name: "Group B", exact: true }),
    ).toBeVisible();
  }
});

test("cancels a quality playback drilldown when restoring a different analysis query", async ({
  page,
}) => {
  const connection = await login(page),
    a = panelConfig(),
    b = panelConfig();
  a.panels = ["analysis"];
  b.panels = ["analysis"];
  b.queries.analysis.metric = "views";
  b.queries.analysis.measurement = "count";
  const first = await storedView(page, connection, "Quality drilldown", a);
  const second = await storedView(page, connection, "Volume query", b);
  await page.route(
    "**/v1/data/metrics/video_startup_time/insights?*",
    (route) =>
      route.fulfill({
        json: {
          data: [
            {
              filter_column: "browser",
              filter_value: "Chrome",
              metric: 100,
              total_views: 1,
              negative_impact_score: 0,
              orilla: { valid_metric_views: 1 },
            },
          ],
          timeframe: [1, 2],
          orilla: {
            baseline: 100,
            coverage: { selected_views: 1, valid_metric_views: 1 },
          },
          meta: { unit: "ms", aggregation: "view_end" },
        },
      }),
  );
  await refreshViews(page);
  await chooseView(page, first.id);
  let release = () => {},
    started = () => {};
  const gate = new Promise<void>((r) => (release = r)),
    arrived = new Promise<void>((r) => (started = r));
  await page.route("**/v1/data/video-views?*", async (route) => {
    started();
    await gate;
    await route
      .fulfill({ json: { data: [], timeframe: [1, 2] } })
      .catch(() => {});
  });
  try {
    await page
      .getByRole("button", { name: 'View playbacks for "Chrome"', exact: true })
      .click();
    await arrived;
    await expect(
      page.getByRole("region", { name: "Group views", exact: true }),
    ).toBeVisible();
    const cancelled = page.waitForEvent("requestfailed", {
      predicate: (r) => r.url().includes("/data/video-views?"),
    });
    await chooseView(page, second.id);
    await expect(
      page.getByRole("region", { name: "Group views", exact: true }),
    ).toHaveCount(0);
    await cancelled;
    release();
    await expect(
      page.getByRole("combobox", { name: "Insights metric", exact: true }),
    ).toHaveValue("views");
    await chooseView(page, first.id);
    await expect(
      page.getByRole("region", { name: "Group views", exact: true }),
    ).toHaveCount(0);
  } finally {
    release();
  }
});
