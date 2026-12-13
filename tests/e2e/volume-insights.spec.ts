import { test, expect, type Page } from "@playwright/test";
import { Pool } from "pg";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
const database = "volume_browser_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL,
  org = randomUUID(),
  env = randomUUID(),
  empty = randomUUID(),
  user = randomUUID(),
  session = randomBytes(32).toString("base64url"),
  stamp = Date.now() - 300000;
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../../apps/api/src/app.js").buildApp>>,
  created = false;
test.beforeAll(async () => {
  const local = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  admin = new Pool({
    connectionString: previous ?? local.DATABASE_URL,
    max: 1,
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(previous ?? local.DATABASE_URL);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Volume browser')",
    [org],
  );
  for (const [id, name] of [
    [env, "Principal"],
    [empty, "Vacío"],
  ]) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [id, name]);
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
      [id, org, name],
    );
  }
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector','fixture')",
    [user, user + "@volume.example.test"],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
    [org, user],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,'unused',now()+interval '1 hour')",
    [createHash("sha256").update(session).digest("hex"), user],
  );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [randomUUID(), env, randomUUID()],
  );
  for (const [b, time, viewer] of [
    ["Bad", 10000, "A"],
    ["Bad", 20000, "A"],
    ["Good", 30000, "A"],
    ["Good", 0, "B"],
    ["Unknown", null, null],
    [null, 5000, "B"],
  ] as const) {
    const id = randomUUID(),
      p = {
        viewId: id,
        videoId: "course",
        viewerId: viewer,
        attempted: true,
        firstFrame: true,
        startedAt: stamp,
        endedAt: stamp + 20000,
        lastOccurredAt: stamp + 20000,
        playingTimeMs: time,
        watchTimeMs: time === null ? null : time + 1000,
        startupTimeMs: 1000,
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
          viewer_browser_name: b,
          video_id: "course",
          video_title: "Taller de prueba",
          video_series: "Volume",
        },
      };
    await pool.query(
      "INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,first_event_at,last_event_at,last_received_at,finalized_at) VALUES($1,$2,$5,$3,to_timestamp($4/1000.0),to_timestamp(($4+20000)/1000.0),now(),now())",
      [id, env, JSON.stringify(p), stamp, id],
    );
  }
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
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
async function capture(page: Page, state: string) {
  if (process.env.CAPTURE_VOLUME !== "1") return;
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
    const path = `apps/web/.impeccable/review/volume-insights-${state}-${size}`;
    await page.screenshot({
      path: path + ".png",
      fullPage: true,
      animations: "disabled",
    });
    const meta = await page.evaluate(() => ({
      viewportWidth: innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      scrollY,
      font: getComputedStyle(document.body).fontFamily,
    }));
    expect(meta.documentWidth).toBe(meta.viewportWidth);
    await writeFile(path + ".json", JSON.stringify(meta, null, 2) + "\n");
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}
// Catches treating volume as bad quality, double-counted distinct viewers, wrong units/drilldown and obsolete metric results.
test("reader explores volume shares, exact started groups, supported measurements, retry and stale scope safely", async ({
  page,
}) => {
  page.setDefaultTimeout(7000);
  test.setTimeout(60000);
  page.on("pageerror", (e) => console.error("PAGE_ERROR", e.message));
  const calls: Array<{ method: string; path: string }> = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/v1/data/"))
      calls.push({ method: r.method(), path: u.pathname + u.search });
  });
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
  await page.goto("/");
  await page.getByRole("link", { name: "Analytics", exact: true }).click();
  await page
    .getByRole("button", { name: "Compare metrics", exact: true })
    .click();
  const region = page.getByRole("region", {
    name: "Comparisons and insights",
    exact: true,
  });
  const metric = region.getByRole("combobox", {
      name: "Insights metric",
      exact: true,
    }),
    measure = region.getByRole("combobox", {
      name: "Measurement",
      exact: true,
    });
  await metric.selectOption("views");
  await expect(measure).toHaveValue("count");
  await expect(measure.getByRole("option")).toHaveCount(1);
  await expect(region).toContainText("Population total: 6");
  let table = region.getByRole("table", {
    name: "Volume insights",
    exact: true,
  });
  await expect(table).toBeVisible();
  await expect(
    table.getByRole("row").filter({ hasText: '"Bad"' }),
  ).toContainText("33.33");
  await expect(region).toContainText("does not indicate quality");
  await capture(page, "views");
  await metric.selectOption("unique_viewers");
  await expect(region).toContainText("Population total: 2");
  await expect(
    table.getByRole("row").filter({ hasText: '"Good"' }),
  ).toContainText("100");
  await expect(region).toContainText("several groups");
  await region
    .getByRole("button", { name: 'View playbacks for "Bad"', exact: true })
    .click();
  const group = region.getByRole("region", {
    name: "Group views",
    exact: true,
  });
  await expect(group.getByRole("table").getByRole("row")).toHaveCount(3);
  await expect(group).toContainText("started");
  expect(
    calls.some(
      (c) =>
        c.path.startsWith("/v1/data/video-views?") &&
        new URL(c.path, "http://fixture").searchParams.get("aggregation") ===
          "view_start",
    ),
  ).toBe(true);
  await capture(page, "unique");
  await page.route(
    "**/v1/data/metrics/playing_time/insights?*",
    (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ message: "Temporary fixture failure" }),
      }),
    { times: 1 },
  );
  await metric.selectOption("playing_time");
  await expect(region.getByRole("alert")).toBeVisible();
  await expect(table).toHaveCount(0);
  await region
    .getByRole("button", { name: "Retry insights", exact: true })
    .click();
  await expect(measure).toHaveValue("sum");
  await expect(region).toContainText("Population total: 65 s");
  await measure.selectOption("count");
  await expect(region).toContainText("Population total: 5");
  await expect(
    table.getByRole("row").filter({ hasText: '"Bad"' }),
  ).not.toContainText("ms");
  await measure.selectOption("avg");
  await expect(region).toContainText("Population value: 13 s");
  await expect(region).toContainText("does not identify causes");
  await metric.selectOption("video_startup_time");
  await expect(
    region.getByRole("table", { name: "Quality insights", exact: true }),
  ).toBeVisible();
  await expect(measure).toHaveValue("median");
  await expect(region).toContainText("Population value: 1 s");
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  await page.route(
    "**/v1/data/metrics/unique_viewers/insights?*",
    async (route) => {
      const response = await route.fetch();
      entered();
      await gate;
      await route.fulfill({ response }).catch(() => {});
    },
    { times: 1 },
  );
  try {
    await metric.selectOption("unique_viewers");
    await started;
    await metric.selectOption("views");
    await expect(region).toContainText("Population total: 6");
    release();
    await expect(region).toContainText("Population total: 6");
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    await page
      .getByRole("button", { name: "Compare metrics", exact: true })
      .click();
    await metric.selectOption("views");
    await expect(region).toContainText("Population total: 0");
    await expect(region).toContainText("There are no completed views");
    await expect(
      region.getByRole("table", { name: "Volume insights", exact: true }),
    ).toHaveCount(0);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
  expect(calls.every((c) => c.method === "GET")).toBe(true);
});
test("group opening, pagination and retry reuse the resolved insight window", async ({
  page,
}) => {
  // Resolve a real insight at an earlier request clock without sleeping. Only
  // pagination metadata is enlarged to exercise page/retry request construction.
  const end = Math.ceil(Date.now() / 1000) - 20,
    window = [end - 86400, end],
    requests: URL[] = [];
  await page.route("**/v1/data/metrics/views/insights?*", async (route) => {
    const url = new URL(route.request().url());
    url.searchParams.delete("timeframe[]");
    for (const t of window) url.searchParams.append("timeframe[]", String(t));
    const response = await route.fetch({ url: url.href });
    expect((await response.json()).timeframe).toEqual(window);
    await route.fulfill({ response });
  });
  let failed = false,
    expired = false;
  await page.route("**/v1/data/video-views?*", async (route) => {
    const url = new URL(route.request().url());
    if (
      url.searchParams.get("dimension") !== "browser" ||
      url.searchParams.get("value") !== "Bad"
    ) {
      await route.continue();
      return;
    }
    requests.push(url);
    if (expired) {
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            type: "invalid_timeframe",
            message: "Timeframe must be within retained analytics (30 days).",
          },
        }),
      });
      return;
    }
    if (url.searchParams.get("page") === "2" && !failed) {
      failed = true;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ message: "Temporary fixture failure" }),
      });
      return;
    }
    const response = await route.fetch(),
      body = await response.json();
    await route.fulfill({ response, json: { ...body, total_row_count: 26 } });
  });
  try {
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
    await page.goto("/");
    await page.getByRole("link", { name: "Analytics", exact: true }).click();
    await page
      .getByRole("button", { name: "Compare metrics", exact: true })
      .click();
    const region = page.getByRole("region", {
      name: "Comparisons and insights",
      exact: true,
    });
    await region
      .getByRole("combobox", { name: "Insights metric", exact: true })
      .selectOption("views");
    await expect(region).toContainText("Population total: 6");
    await region
      .getByRole("button", { name: 'View playbacks for "Bad"', exact: true })
      .click();
    const group = region.getByRole("region", {
      name: "Group views",
      exact: true,
    });
    await expect(group.getByRole("table")).toBeVisible();
    expect(requests[0].searchParams.getAll("timeframe[]")).toEqual(
      window.map(String),
    );
    await group
      .getByRole("button", { name: "Next group page", exact: true })
      .click();
    await expect(group.getByRole("alert")).toBeVisible();
    await group
      .getByRole("button", {
        name: "Retry group views",
        exact: true,
      })
      .click();
    await expect(group).toContainText("Page 2");
    await expect(group.getByRole("alert")).toHaveCount(0);
    expect(requests).toHaveLength(3);
    for (const url of requests) {
      expect(url.searchParams.getAll("timeframe[]")).toEqual(
        window.map(String),
      );
      expect(url.searchParams.get("aggregation")).toBe("view_start");
      expect(url.searchParams.get("value")).toBe("Bad");
    }
    expired = true;
    await group
      .getByRole("button", { name: "Previous group page", exact: true })
      .click();
    await expect(group.getByRole("alert")).toContainText(
      "Refresh insights and open the group again.",
    );
  } finally {
    await page.unrouteAll({ behavior: "wait" });
  }
});
