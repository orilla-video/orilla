import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import { digest } from "../../apps/api/src/modules/identity/session.js";

test("readers compare cohorts, inspect quality groups and retain scope, unknowns and mobile layout", async ({
  page,
}) => {
  test.setTimeout(90000);
  page.setDefaultTimeout(7000);
  const org = randomUUID(),
    env = randomUUID(),
    empty = randomUUID(),
    user = randomUUID(),
    session = randomBytes(32).toString("base64url"),
    stamp = Date.now() - 300000,
    calls: Array<{ method: string; path: string; env: string | undefined }> =
      [];
  let release = () => {};
  async function seed(browser: string | null, startup: number | null) {
    const id = randomUUID(),
      p = {
        viewId: id,
        videoId: "course",
        viewerId: id,
        attempted: true,
        firstFrame: true,
        startedAt: stamp,
        endedAt: stamp + 20000,
        lastOccurredAt: stamp + 20000,
        playingTimeMs: 10000,
        watchTimeMs: 11000,
        startupTimeMs: startup,
        rebufferCount: 0,
        rebufferTimeMs: 0,
        rebufferRatio: 0,
        seekTimeMs: null,
        seekCount: 0,
        startupFailure: false,
        playbackFailure: false,
        hasFatalError: false,
        errors: [],
        quality: { weightedBitrateBps: 1000000 },
        attributes: {
          viewer_browser_name: browser,
          video_id: "course",
          video_title: "Curso de prueba",
        },
      };
    await pool.query(
      "INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,first_event_at,last_event_at,last_received_at,finalized_at) VALUES($1,$2,$5,$3,to_timestamp($4/1000.0),to_timestamp(($4+20000)/1000.0),now(),now())",
      [id, env, JSON.stringify(p), stamp, id],
    );
  }
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Análisis de prueba')",
      [org],
    );
    for (const [id, name] of [
      [env, "Principal"],
      [empty, "Vacío"],
    ]) {
      await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
        id,
        "Metric panel fixture",
      ]);
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
        [id, org, name],
      );
    }
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector de prueba','synthetic')",
      [user, user + "@metric-panel.example.test"],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
      [org, user],
    );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,'unused',now()+interval '1 hour')",
      [digest(session), user],
    );
    await pool.query(
      "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
      [randomUUID(), env, "metric-panel-" + randomUUID()],
    );
    for (const [b, s] of [
      ["Bad", 5000],
      ["Bad", 9000],
      ["Good", 1000],
      ["Good", 1000],
      ["Unknown", null],
      [null, 3333],
      ["", 777],
      ["__empty__", 888],
      ["<b>literal</b>", 2222],
    ] as const)
      await seed(b, s);
    for (let i = 0; i < 28; i++)
      await seed("Other-" + String(i).padStart(2, "0"), 1000);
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
    page.on("request", (r) => {
      const u = new URL(r.url());
      if (u.pathname.startsWith("/v1/data/"))
        calls.push({
          method: r.method(),
          path: u.pathname + u.search,
          env: r.headers()["x-environment-id"],
        });
    });
    await page.goto("/");
    await page.getByRole("link", { name: "Analytics", exact: true }).click();
    const button = page.getByRole("button", {
      name: "Compare metrics",
      exact: true,
    });
    if ((await button.count()) === 0) {
      await mkdir(".local/metric-panel", { recursive: true });
      await page.screenshot({
        path: ".local/metric-panel/incumbent-desktop.png",
        fullPage: true,
      });
    }
    await button.click();
    const region = page.getByRole("region", {
      name: "Comparisons and insights",
      exact: true,
    });
    await expect(region).toBeVisible();
    const comparedTable = region.getByRole("table", {
      name: "Metric comparison",
      exact: true,
    });
    await region
      .getByRole("button", { name: 'Compare "Bad"', exact: true })
      .click();
    await expect(comparedTable).toBeVisible();
    await expect(
      region
        .getByRole("combobox", { name: "Group A", exact: true })
        .getByRole("option", { name: '"Good"', exact: true }),
    ).toHaveCount(1);
    await region
      .getByRole("combobox", { name: "Group A", exact: true })
      .selectOption(JSON.stringify(["Bad"]));
    await region
      .getByRole("combobox", { name: "Group B", exact: true })
      .selectOption(JSON.stringify(["Good"]));
    await region
      .getByRole("button", { name: "Compare groups", exact: true })
      .click();
    const table = region.getByRole("table", {
      name: "Metric comparison",
      exact: true,
    });
    await expect(table).toBeVisible();
    const startup = table
      .getByRole("row")
      .filter({ hasText: "Video startup time" });
    await expect(startup).toContainText("median");
    await expect(startup).toContainText("7 s");
    await expect(startup).toContainText("1 s");
    await expect(startup).toContainText("−6 s");
    await expect(startup).toContainText("2 of 2");
    await region.getByText("All measurements", { exact: true }).first().click();
    await expect(
      region.getByRole("table", { name: "All measurements", exact: true }),
    ).toBeVisible();
    const countRow = region
      .getByRole("table", { name: "All measurements", exact: true })
      .getByRole("row")
      .filter({ hasText: "Video startup time" })
      .filter({ hasText: "count" });
    await expect(countRow.getByRole("cell").first()).toHaveText(
      /^2\s*2 of 2 with data$/,
    );
    await region.getByText("All measurements", { exact: true }).first().click();
    await region
      .getByRole("button", { name: "More values", exact: true })
      .click();
    await expect(
      region
        .getByRole("combobox", { name: "Group B", exact: true })
        .getByRole("option", { name: "No data (missing)", exact: true }),
    ).toHaveCount(1);
    for (const [value, expected] of [
      [null, "3.33 s"],
      ["", "777 ms"],
      ["__empty__", "888 ms"],
      ["<b>literal</b>", "2.22 s"],
    ] as const) {
      await region
        .getByRole("combobox", { name: "Group B", exact: true })
        .selectOption(JSON.stringify([value]));
      await region
        .getByRole("button", { name: "Compare groups", exact: true })
        .click();
      await expect(startup).toContainText(expected);
    }
    await expect(region.locator("b")).toHaveCount(0);
    await region
      .getByRole("combobox", { name: "Group B", exact: true })
      .selectOption(JSON.stringify(["Unknown"]));
    await region
      .getByRole("button", { name: "Compare groups", exact: true })
      .click();
    await expect(startup).toContainText("No data");
    await expect(startup).toContainText("0 of 1");
    const insights = region.getByRole("table", {
      name: "Quality insights",
      exact: true,
    });
    await expect(insights).toBeVisible();
    await region
      .getByRole("button", { name: 'Compare "Bad"', exact: true })
      .click();
    await expect(table).toBeVisible();
    await expect(
      table.getByRole("row").filter({ hasText: "Video startup time" }),
    ).toContainText("7 s");
    await region
      .getByRole("button", { name: 'View playbacks for "Bad"', exact: true })
      .click();
    const views = region.getByRole("table", {
      name: "Group views",
      exact: true,
    });
    await expect(views.getByRole("row")).toHaveCount(3);
    await views
      .getByRole("button", { name: "View details", exact: true })
      .first()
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
    let fail = true;
    await page.route("**/v1/data/metrics/*/insights?*", async (route) => {
      if (fail) {
        fail = false;
        await route.fulfill({
          status: 503,
          json: { message: "Fallo temporal de consulta" },
        });
      } else await route.continue();
    });
    await region
      .getByRole("button", { name: "Refresh insights", exact: true })
      .click();
    await expect(region.getByRole("alert")).toContainText(
      "Fallo temporal de consulta",
    );
    await region
      .getByRole("button", { name: "Retry insights", exact: true })
      .click();
    await expect(region.getByRole("alert")).toHaveCount(0);
    await page.unroute("**/v1/data/metrics/*/insights?*");
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    if (process.env.CAPTURE_METRIC_PANEL === "1")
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
          path: `apps/web/.impeccable/review/metric-panel-${device}.png`,
          fullPage: true,
        });
        await writeFile(
          `apps/web/.impeccable/review/metric-panel-${device}.json`,
          JSON.stringify(
            await page.evaluate(() => ({
              viewport: innerWidth,
              document: document.documentElement.scrollWidth,
              scrollY,
              font: getComputedStyle(document.querySelector("h1")!).fontFamily,
            })),
            null,
            2,
          ),
        );
        await region.screenshot({
          path: `apps/web/.impeccable/review/metric-panel-section-${device}.png`,
        });
      }
    const scopedStart = calls.length;
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("course");
    await page
      .getByRole("combobox", { name: "Period", exact: true })
      .selectOption("7:days");
    await region
      .getByRole("button", { name: 'Compare "Bad"', exact: true })
      .click();
    await expect(table).toBeVisible();
    expect(
      calls
        .slice(scopedStart)
        .some(
          (c) =>
            c.path.includes("/insights") &&
            new URL(c.path, "http://local").searchParams
              .getAll("filters[]")
              .includes("video_id:course") &&
            new URL(c.path, "http://local").searchParams
              .getAll("timeframe[]")
              .includes("7:days"),
        ),
    ).toBe(true);
    await page
      .getByRole("combobox", { name: "Period", exact: true })
      .selectOption("30:days");
    await page.route("**/v1/data/metrics/comparison?*", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await route.continue();
    });
    await region
      .getByRole("button", { name: 'Compare "Bad"', exact: true })
      .click();
    await expect(table).toBeVisible();
    await expect(region.getByRole("alert")).toHaveCount(0);
    await page.unroute("**/v1/data/metrics/comparison?*");
    let ready!: () => void;
    const pending = new Promise<void>((r) => (ready = r)),
      gate = new Promise<void>((r) => (release = r));
    let old = true;
    await page.route("**/v1/data/metrics/comparison?*", async (route) => {
      if (old) {
        old = false;
        const response = await route.fetch();
        ready();
        await gate;
        await route.fulfill({ response }).catch(() => {});
      } else await route.continue();
    });
    await region
      .getByRole("button", { name: "Compare groups", exact: true })
      .click();
    await pending;
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    await page
      .getByRole("button", { name: "Compare metrics", exact: true })
      .click();
    await expect(
      region.getByRole("table", {
        name: "Metric comparison",
        exact: true,
      }),
    ).toHaveCount(0);
    release();
    await expect(region).toContainText("There are no valid measurements");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(
      calls.some(
        (c) => c.env === env && c.path.includes("/metrics/comparison"),
      ),
    ).toBe(true);
    expect(
      calls.some((c) => c.env === empty && c.path.includes("/insights")),
    ).toBe(true);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [env, empty],
    ]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});
