import { selectAnalyticsView } from "./fixtures/analytics-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { digest } from "../../apps/api/src/modules/identity/session.js";

test("readers inspect coherent quality and mode analytics, compare values, recover errors and isolate scope", async ({
  page,
}) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(8000);
  const org = randomUUID(),
    env = randomUUID(),
    empty = randomUUID(),
    user = randomUUID(),
    email = user + "@subview-browser.example.test",
    password = "Subview browser fixture123!";
  const b0 = Math.floor(Date.now() / 3600000) * 3600000 - 7200000,
    calls: { path: string; method: string }[] = [];
  let releaseLoad = () => {},
    releaseOld = () => {};
  const loadGate = new Promise<void>((r) => (releaseLoad = r));
  async function view(
    video: string,
    fields: {
      status?: string;
      counter?: number | null;
      unplaced?: number;
      finalized?: boolean;
      from?: number;
      to?: number;
    } = {},
  ) {
    const id = randomUUID(),
      from = fields.from ?? b0,
      to = fields.to ?? b0 + 4200000,
      counter = fields.counter === undefined ? 0 : fields.counter;
    const projection = {
      attempted: true,
      firstFrame: true,
      videoId: video,
      viewerId: id,
      startedAt: from,
      endedAt: to,
      lastOccurredAt: to,
      playingTimeMs: counter,
      watchTimeMs: counter,
      startupTimeMs: 100,
      rebufferTimeMs: 0,
      rebufferRatio: 0,
      rebufferCount: 0,
      errors: [],
      quality: { weightedBitrateBps: null },
      attributes: {
        video_id: video,
        video_title:
          video === "curso-a"
            ? "Curso A"
            : video === "curso-b"
              ? "Curso B"
              : video,
      },
    };
    const subviews = {
      version: 1,
      status: fields.status ?? "ready",
      firstOccurredAt: from,
      lastOccurredAt: to,
      playingTimeMs: counter,
      placedPlayingTimeMs:
        counter === null ? null : counter - (fields.unplaced ?? 0),
      unplacedPlayingTimeMs: counter === null ? null : (fields.unplaced ?? 0),
    };
    await pool.query(
      `INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,subviews,engagement,event_count,first_event_at,last_event_at,last_received_at,finalized_at)
   VALUES($1,$2,$3,$4,$5,'{"version":1,"status":"missing"}',0,to_timestamp($6/1000.0),to_timestamp($7/1000.0),now(),CASE WHEN $8 THEN now() ELSE NULL END)`,
      [
        id,
        env,
        randomUUID(),
        JSON.stringify(projection),
        JSON.stringify(subviews),
        from,
        to,
        fields.finalized !== false,
      ],
    );
    return id;
  }
  async function interval(
    id: string,
    seq: number,
    at: number,
    ms: number,
    width: number | null,
    height: number | null,
    mode: string,
    fps: number | null = 24,
  ) {
    for (const [type, attrs] of [
      [
        "rendition",
        {
          video_source_width: width,
          video_source_height: height,
          video_source_bitrate:
            height === 720 ? 1500000 : height === 360 ? 500000 : null,
          video_source_fps: fps,
          video_source_codec: height ? "avc1.42c01e" : null,
          video_source_rendition_name: null,
        },
      ],
      ["playback_mode", { player_playback_mode: mode }],
    ] as const)
      await pool.query(
        "INSERT INTO data_subviews(view_id,tenant_id,subview_type,from_sequence,to_sequence,start_ms,end_ms,playing_ms,attrs,attribution) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'observed')",
        [id, env, type, seq - 1, seq, at, at + 1000, ms, JSON.stringify(attrs)],
      );
  }
  async function capture(state: string) {
    if (process.env.CAPTURE_DATA_SUBVIEWS_UI !== "1") return;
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
        path: `apps/web/.impeccable/review/data-subviews-${state}-${device}.png`,
        fullPage: true,
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Data subviews browser fixture')",
      [org],
    );
    for (const [id, name] of [
      [env, "Principal"],
      [empty, "Vacío"],
    ]) {
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Data subviews browser fixture')",
        [id],
      );
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
        [id, org, name],
      );
    }
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector',$3)",
      [user, email, await hashPassword(password)],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
      [org, user],
    );
    await pool.query(
      "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
      [randomUUID(), env, "subviews-chart-" + randomUUID()],
    );
    const a = await view("curso-a", { counter: 1050, unplaced: 50 }),
      b = await view("curso-b", { counter: 250 });
    await view("curso-a", { status: "missing", counter: null });
    await view("pending", {
      finalized: false,
      from: b0 + 5400000,
      to: Date.now(),
    });
    await interval(a, 2, b0 + 600000, 700, 640, 360, "standard");
    await interval(a, 3, b0 + 4200000, 300, 1280, 720, "fullscreen", 30);
    await interval(b, 2, b0 + 4200000, 250, null, null, "fullscreen", null);
    page.on("request", (r) => {
      const u = new URL(r.url());
      if (u.pathname.includes("/subview-metrics/"))
        calls.push({ path: u.pathname + u.search, method: r.method() });
    });
    await page.goto("/");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByLabel("Environment", { exact: true }).selectOption(env);
    await page.getByRole("link", { name: "Analytics", exact: true }).click();
    let first = true;
    await page.route(
      "**/v1/data/subview-metrics/playing_time/rendition/breakdown-timeseries?*",
      async (route) => {
        if (first) {
          first = false;
          await loadGate;
          await route.fulfill({
            status: 503,
            json: { message: "Synthetic unavailable" },
          });
        } else await route.continue();
      },
    );
    await selectAnalyticsView(page, "Quality and mode");
    const region = page.getByRole("region", {
      name: "Quality and mode",
      exact: true,
    });
    await expect(region.getByRole("status")).toContainText("Loading");
    releaseLoad();
    await expect(region.getByRole("alert")).toContainText("Could not load");
    await region
      .getByRole("button", { name: "Retry quality and mode", exact: true })
      .click();
    await page.unrouteAll({ behavior: "wait" });
    await expect(region).toContainText("2 of 3 views");
    await expect(region).toContainText("Partial coverage");
    await expect(
      region.getByText("1.25 s", { exact: true }).first(),
    ).toBeVisible();
    await expect(region).toContainText("without a reliable date");
    const distribution = region.getByRole("table", {
      name: "Playing time distribution",
      exact: true,
    });
    await expect(distribution).toContainText("640 × 360");
    await expect(distribution).toContainText("1280 × 720");
    await expect(distribution).toContainText("Unknown resolution");
    await expect(distribution).toContainText("56");
    await expect(
      region.getByRole("img", {
        name: "Playing time by quality",
        exact: true,
      }),
    ).toBeVisible();
    await expect(region).toContainText("Complete data through");
    expect(
      calls.filter(
        (c) => c.path.includes("/overall") || c.path.includes("/breakdown?"),
      ),
    ).toEqual([]);
    await region.getByText("View interval data", { exact: true }).click();
    const times = region.getByRole("table", {
      name: "Playing time by interval",
      exact: true,
    });
    await expect(times).toContainText("Partial");
    await expect(times).toContainText("Complete");
    await capture("quality");
    await region
      .getByRole("button", { name: "Refresh quality and mode", exact: true })
      .click();
    await expect(times).toBeVisible();
    await region
      .getByRole("combobox", { name: "Group quality by", exact: true })
      .selectOption("fps");
    await expect(distribution).toContainText("24 FPS");
    await expect(distribution).toContainText("Unknown FPS");
    await region
      .getByRole("combobox", { name: "Breakdown", exact: true })
      .selectOption("playback_mode");
    await expect(
      region.getByRole("combobox", {
        name: "Group quality by",
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(distribution).toContainText("Normal");
    await expect(distribution).toContainText("Fullscreen");
    await expect(
      region.getByRole("img", {
        name: "Playing time by mode",
        exact: true,
      }),
    ).toBeVisible();
    await capture("mode");
    await region
      .getByRole("combobox", { name: "Breakdown", exact: true })
      .selectOption("rendition");
    await region
      .getByRole("combobox", { name: "Group quality by", exact: true })
      .selectOption("resolution");
    await region
      .getByRole("button", { name: "Compare values", exact: true })
      .click();
    await region
      .getByRole("combobox", { name: "Comparison dimension", exact: true })
      .selectOption("video_id");
    await region
      .getByRole("checkbox", { name: 'Compare "curso-a"', exact: true })
      .check();
    await region
      .getByRole("checkbox", { name: 'Compare "curso-b"', exact: true })
      .check();
    await pool.query("DELETE FROM data_subviews WHERE view_id=$1", [b]);
    await region
      .getByRole("button", { name: "Apply comparison", exact: true })
      .click();
    await expect(
      region.getByRole("region", {
        name: 'Comparison: "curso-a"',
        exact: true,
      }),
    ).toContainText("640 × 360");
    await expect(
      region.getByRole("region", {
        name: 'Comparison: "curso-b"',
        exact: true,
      }),
    ).toContainText("No time data");
    await region
      .getByRole("button", { name: 'Remove "curso-b"', exact: true })
      .click();
    await expect(
      region.getByRole("region", {
        name: 'Comparison: "curso-b"',
        exact: true,
      }),
    ).toHaveCount(0);
    const literal = await view("__empty__", { counter: 400 });
    await interval(literal, 2, b0 + 4200000, 400, 1920, 1080, "standard", 60);
    await page
      .getByRole("button", { name: "Refresh analytics", exact: true })
      .click();
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("__empty__");
    await expect(
      region.getByText("400 ms", { exact: true }).first(),
    ).toBeVisible();
    expect(
      calls.some((c) =>
        new URL(c.path, "http://local").searchParams
          .getAll("filters[]")
          .includes("video_id:\\__empty__"),
      ),
    ).toBe(true);
    let readyOld!: () => void;
    const oldReady = new Promise<void>((r) => (readyOld = r)),
      oldGate = new Promise<void>((r) => (releaseOld = r));
    let old = true;
    await page.route(
      "**/v1/data/subview-metrics/playing_time/rendition/breakdown-timeseries?*",
      async (route) => {
        if (old) {
          old = false;
          const response = await route.fetch();
          readyOld();
          await oldGate;
          await route.fulfill({ response }).catch(() => {});
        } else await route.continue();
      },
    );
    await region
      .getByRole("button", { name: "Refresh quality and mode", exact: true })
      .click();
    await oldReady;
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    await selectAnalyticsView(page, "Quality and mode");
    await expect(region).toContainText("There are no completed views");
    releaseOld();
    await expect(
      region.getByRole("table", {
        name: "Playing time distribution",
        exact: true,
      }),
    ).toHaveCount(0);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  } finally {
    releaseLoad();
    releaseOld();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [env, empty],
    ]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});

test("unknown coverage differs from measured zero, and comparison selectors retain literal identities across pages and search", async ({
  page,
}) => {
  test.setTimeout(90000);
  page.setDefaultTimeout(8000);
  const org = randomUUID(),
    env = randomUUID(),
    user = randomUUID(),
    session = randomBytes(32).toString("base64url"),
    stamp = Date.now() - 300000,
    comparisons: string[][] = [];
  async function seed(
    video: string,
    title: string | null,
    status: "ready" | "missing",
    counter: number | null,
  ) {
    const id = randomUUID(),
      projection = {
        attempted: true,
        firstFrame: true,
        videoId: video,
        viewerId: id,
        startedAt: stamp,
        endedAt: stamp + 2000,
        lastOccurredAt: stamp + 2000,
        playingTimeMs: counter,
        watchTimeMs: counter,
        startupTimeMs: 10,
        rebufferTimeMs: 0,
        rebufferRatio: 0,
        errors: [],
        quality: { weightedBitrateBps: null },
        attributes: { video_id: video, video_title: title },
      };
    const subviews = {
      version: 1,
      status,
      firstOccurredAt: stamp,
      lastOccurredAt: stamp + 2000,
      playingTimeMs: counter,
      placedPlayingTimeMs: counter,
      unplacedPlayingTimeMs: counter === null ? null : 0,
    };
    await pool.query(
      `INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,subviews,engagement,first_event_at,last_event_at,last_received_at,finalized_at)
   VALUES($1,$2,$3,$4,$5,'{"version":1,"status":"missing"}',to_timestamp($6/1000.0),to_timestamp(($6+2000)/1000.0),now(),now())`,
      [
        id,
        env,
        randomUUID(),
        JSON.stringify(projection),
        JSON.stringify(subviews),
        stamp,
      ],
    );
    if (counter && status === "ready")
      for (const [type, attrs] of [
        [
          "rendition",
          {
            video_source_width: 640,
            video_source_height: 360,
            video_source_fps: 24,
            video_source_codec: "avc1.fixture",
          },
        ],
        ["playback_mode", { player_playback_mode: "standard" }],
      ] as const)
        await pool.query(
          "INSERT INTO data_subviews(view_id,tenant_id,subview_type,from_sequence,to_sequence,start_ms,end_ms,playing_ms,attrs,attribution) VALUES($1,$2,$3,1,2,$4,$5,$6,$7,'observed')",
          [
            id,
            env,
            type,
            stamp + 1000,
            stamp + 2000,
            counter,
            JSON.stringify(attrs),
          ],
        );
  }
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Data subviews browser fixture')",
      [org],
    );
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data subviews browser fixture')",
      [env],
    );
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Principal')",
      [env, org],
    );
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector','synthetic')",
      [user, user + "@subview-selectors.example.test"],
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
      [randomUUID(), env, "subview-selector-" + randomUUID()],
    );
    await seed("unknown", "Sin cobertura", "missing", null);
    await seed("zero", "Cero medido", "ready", 0);
    const long = "Value largo " + "課".repeat(400),
      titles = [
        null,
        "",
        "__empty__",
        "\\prefijo",
        "<b>literal</b>",
        "x%_",
        "X%_",
        long,
        ...Array.from(
          { length: 30 },
          (_, i) => "value-" + String(i).padStart(2, "0"),
        ),
      ];
    for (const title of titles) await seed("catalog", title, "ready", 100);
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
      if (u.pathname.endsWith("/comparison"))
        comparisons.push(u.searchParams.getAll("values[]"));
    });
    await page.goto("/");
    await page.getByRole("link", { name: "Analytics", exact: true }).click();
    await selectAnalyticsView(page, "Quality and mode");
    const region = page.getByRole("region", {
      name: "Quality and mode",
      exact: true,
    });
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("unknown");
    await expect(region).toContainText(
      "There are no usable playback intervals",
    );
    await expect(region.getByText("0 ms", { exact: true })).toHaveCount(0);
    await expect(region.getByRole("img")).toHaveCount(0);
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("zero");
    await expect(region).toContainText("1 of 1 views");
    await expect(
      region.getByText("0 ms", { exact: true }).first(),
    ).toBeVisible();
    await expect(region).toContainText("No playing time was recorded");
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("catalog");
    await region
      .getByRole("button", { name: "Compare values", exact: true })
      .click();
    await region
      .getByRole("combobox", { name: "Comparison dimension", exact: true })
      .selectOption("video_title");
    const table = region.getByRole("table", {
      name: "Values available for comparison",
      exact: true,
    });
    await expect(table.getByRole("row")).toHaveCount(26);
    for (const title of ["", "__empty__", "\\prefijo", "<b>literal</b>"])
      await region
        .getByRole("checkbox", {
          name: "Compare " + JSON.stringify(title),
          exact: true,
        })
        .check();
    await expect(
      region.getByRole("checkbox", {
        name: 'Compare "value-00"',
        exact: true,
      }),
    ).toBeDisabled();
    await expect(region).toContainText("4 of 4 values selected");
    await region
      .getByRole("button", { name: "Apply comparison", exact: true })
      .click();
    await expect(
      region.getByRole("heading", {
        name: "Comparison applied",
        exact: true,
      }),
    ).toBeVisible();
    expect(comparisons.at(-1)).toEqual([
      "\\",
      "\\__empty__",
      "\\\\prefijo",
      "<b>literal</b>",
    ]);
    await expect(region.locator("b")).toHaveCount(0);
    await region
      .getByRole("button", {
        name: "Next comparison values page",
        exact: true,
      })
      .click();
    await expect(
      region.getByRole("checkbox", {
        name: "Compare No data (missing)",
        exact: true,
      }),
    ).toBeDisabled();
    await region
      .getByRole("button", { name: 'Remove ""', exact: true })
      .click();
    await region
      .getByRole("checkbox", {
        name: "Compare No data (missing)",
        exact: true,
      })
      .check();
    await region
      .getByRole("button", { name: "Apply comparison", exact: true })
      .click();
    await expect(
      region.getByRole("region", {
        name: "Comparison: No data (missing)",
        exact: true,
      }),
    ).toContainText("100 ms");
    expect(comparisons.at(-1)).toEqual([
      "\\__empty__",
      "\\\\prefijo",
      "<b>literal</b>",
      "__empty__",
    ]);
    const count = comparisons.length;
    await region
      .getByRole("textbox", { name: "Search values", exact: true })
      .fill("x%_");
    await region
      .getByRole("button", { name: "Search values", exact: true })
      .click();
    await expect(table.getByRole("row")).toHaveCount(2);
    await expect(table).toContainText('"x%_"');
    await expect(table).not.toContainText('"X%_"');
    expect(comparisons).toHaveLength(count);
    await region
      .getByRole("button", {
        name: "Remove " + JSON.stringify("__empty__"),
        exact: true,
      })
      .click();
    await region
      .getByRole("textbox", { name: "Search values", exact: true })
      .fill("Value largo");
    await region
      .getByRole("button", { name: "Search values", exact: true })
      .click();
    await expect(table.getByRole("row")).toHaveCount(2);
    await region
      .getByRole("checkbox", {
        name: "Compare " + JSON.stringify(long),
        exact: true,
      })
      .check();
    await region
      .getByRole("button", { name: "Apply comparison", exact: true })
      .click();
    await expect(
      region.getByRole("region", {
        name: "Comparison: " + JSON.stringify(long),
        exact: true,
      }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(table).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
    await region
      .getByRole("combobox", { name: "Comparison dimension", exact: true })
      .selectOption("video_source_codec");
    await expect(
      region.getByRole("button", { name: "Apply comparison", exact: true }),
    ).toBeDisabled();
    await expect(region).toContainText("0 of 4 values selected");
    await expect(
      region.getByRole("heading", {
        name: "Comparison applied",
        exact: true,
      }),
    ).toHaveCount(0);
  } finally {
    await page.close();
    await pool.query("DELETE FROM tenants WHERE id=$1", [env]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});
