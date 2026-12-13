import { test, expect, type Page } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import {
  digest,
  csrfFor,
} from "../../apps/api/src/modules/identity/session.js";
const org = randomUUID(),
  env = randomUUID(),
  empty = randomUUID();
const people = ["admin", "viewer", "member"].map((role) => ({
  id: randomUUID(),
  role,
  token: randomBytes(32).toString("base64url"),
}));
async function login(page: Page, i = 0) {
  await page.context().addCookies([
    {
      name: "orilla_session",
      value: people[i].token,
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.goto("/");
  await page.getByRole("link", { name: "Analytics", exact: true }).click();
}
const region = (p: Page) =>
  p.getByRole("region", { name: "Saved views", exact: true });
const form = (p: Page) =>
  region(p).getByRole("form", {
    name: "Save analytics view",
    exact: true,
  });
async function newView(page: Page, name: string, team = false) {
  await region(page)
    .getByRole("button", { name: "New view", exact: true })
    .click();
  await form(page).getByLabel("View name", { exact: true }).fill(name);
  if (team) await form(page).getByLabel("Visibility").selectOption("team");
  await form(page)
    .getByRole("button", { name: "Save view", exact: true })
    .click();
  await expect(form(page)).toHaveCount(0);
}
async function capture(page: Page, state: string) {
  if (process.env.CAPTURE_ANALYTICS_PRESETS !== "1") return;
  await mkdir("apps/web/.impeccable/review", { recursive: true });
  for (const [d, width, height] of [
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
      path: `apps/web/.impeccable/review/analytics-presets-${state}-${d}.png`,
      fullPage: true,
      animations: "disabled",
    });
    await writeFile(
      `apps/web/.impeccable/review/analytics-presets-${state}-${d}.json`,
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
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}
test.beforeAll(async () => {
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Saved views browser')",
    [org],
  );
  for (const [id, name] of [
    [env, "Principal"],
    [empty, "Vacío"],
  ]) {
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Saved views browser')",
      [id],
    );
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
      [id, org, name],
    );
  }
  for (const u of people) {
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,'synthetic')",
      [u.id, u.id + "@saved-views.example.test", u.role],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
      [org, u.id, u.role],
    );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [digest(u.token), u.id, digest(csrfFor(u.token))],
    );
  }
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [randomUUID(), env, "preset-" + randomUUID()],
  );
  for (const video of ["course", "interview"]) {
    const id = randomUUID(),
      stamp = Date.now() - 300000,
      p = {
        viewId: id,
        videoId: video,
        viewerId: id,
        attempted: true,
        firstFrame: true,
        startedAt: stamp,
        endedAt: stamp + 20000,
        lastOccurredAt: stamp + 20000,
        playingTimeMs: 10000,
        watchTimeMs: 11000,
        startupTimeMs: 500,
        rebufferCount: 0,
        rebufferTimeMs: 0,
        rebufferRatio: 0,
        seekTimeMs: null,
        seekCount: 0,
        startupFailure: false,
        playbackFailure: false,
        hasFatalError: false,
        errors: [],
        attributes: {
          video_id: video,
          video_title: video === "course" ? "Curso guardado" : "Entrevista",
        },
      };
    await pool.query(
      "INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,first_event_at,last_event_at,last_received_at,finalized_at) VALUES($1::uuid,$2,$1::text,$3,to_timestamp($4/1000.0),to_timestamp(($4+20000)/1000.0),now(),now())",
      [id, env, JSON.stringify(p), stamp],
    );
  }
});
test.afterAll(async () => {
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [env, empty],
  ]);
  await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
  await pool.query("DELETE FROM dashboard_users WHERE id=ANY($1::uuid[])", [
    people.map((u) => u.id),
  ]);
});
test("saves and restores ordered personal/team analytic views with independent timezone and reader preferences", async ({
  page,
  browser,
}) => {
  page.setDefaultTimeout(10000);
  await login(page);
  await page.getByRole("button", { name: "Saved views", exact: true }).click();
  await expect(region(page)).toBeVisible();
  await page
    .getByRole("combobox", { name: "Period", exact: true })
    .selectOption("7:days");
  await page
    .getByRole("combobox", { name: "Video", exact: true })
    .selectOption("course");
  for (const label of [
    "Estimated viewers",
    "Median startup time",
    "Average buffering",
  ])
    await region(page)
      .getByRole("checkbox", { name: label, exact: true })
      .uncheck();
  await region(page)
    .getByRole("button", { name: "Move up Playing time", exact: true })
    .click();
  await region(page)
    .getByRole("checkbox", { name: "Playback errors", exact: true })
    .uncheck();
  await newView(page, "Seguimiento de cursos", true);
  await expect(region(page)).toContainText("Saved view");
  await page.reload();
  await page.getByRole("link", { name: "Analytics", exact: true }).click();
  await page.getByRole("button", { name: "Saved views", exact: true }).click();
  await expect(
    region(page).getByRole("combobox", { name: "Saved view", exact: true }),
  ).toHaveValue(/.+/);
  await expect(
    page.getByRole("combobox", { name: "Period", exact: true }),
  ).toHaveValue("7:days");
  await expect(
    page.getByRole("combobox", { name: "Video", exact: true }),
  ).toHaveValue("course");
  await expect(page.locator(".analytics-statistics dt")).toHaveText([
    "Playing time",
    "Views",
  ]);
  await expect(
    page.getByRole("heading", {
      name: "Playback errors",
      exact: true,
      includeHidden: true,
    }),
  ).toHaveCount(0);
  await expect(
    region(page).getByText("Unsaved changes.", { exact: true }),
  ).toHaveCount(0);
  await capture(page, "saved");
  await newView(page, "Privada del operador");
  const context = await browser.newContext({
    timezoneId: "America/Santo_Domingo",
  });
  try {
    const p = await context.newPage();
    await login(p, 1);
    await p.getByRole("button", { name: "Saved views", exact: true }).click();
    await expect(
      region(p).getByRole("option", { name: /Seguimiento de cursos/ }),
    ).toHaveCount(1);
    await expect(
      region(p).getByRole("option", { name: /Privada del operador/ }),
    ).toHaveCount(0);
    const team = (
      await pool.query(
        "SELECT id FROM analytics_presets WHERE environment_id=$1 AND name='Seguimiento de cursos'",
        [env],
      )
    ).rows[0].id;
    await region(p)
      .getByRole("combobox", { name: "Saved view", exact: true })
      .selectOption(team);
    await expect(region(p)).toContainText("Read-only");
    await expect(
      region(p).getByRole("button", { name: "Save changes", exact: true }),
    ).toHaveCount(0);
    await p
      .getByRole("combobox", { name: "Time zone", exact: true })
      .selectOption("UTC");
    await expect(
      p.getByRole("combobox", { name: "Time zone", exact: true }),
    ).toBeEnabled();
    await newView(p, "Mi lectura");
    await p.reload();
    await p.getByRole("link", { name: "Analytics", exact: true }).click();
    await expect(
      p.getByRole("combobox", { name: "Time zone", exact: true }),
    ).toHaveValue("UTC");
    await p.getByRole("button", { name: "Saved views", exact: true }).click();
    await region(p)
      .getByRole("button", { name: "New view", exact: true })
      .click();
    await form(p)
      .getByLabel("View name", { exact: true })
      .fill("Otra vista personal");
    await expect(
      form(p).getByRole("option", { name: "Team", exact: true }),
    ).toHaveCount(0);
    await capture(p, "editor");
  } finally {
    await context.close();
  }
  await page.reload();
  await page.getByRole("link", { name: "Analytics", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "Time zone", exact: true }),
  ).toHaveValue("local");
});
test("recovers lost writes, preserves newer drafts and keeps stale environment responses out", async ({
  page,
}) => {
  page.setDefaultTimeout(10000);
  await login(page);
  await page.getByRole("button", { name: "Saved views", exact: true }).click();
  let lost = true;
  await page.route(
    "**/dashboard/environments/*/analytics-presets",
    async (r) => {
      if (lost && r.request().method() === "POST") {
        lost = false;
        expect((await r.fetch()).status()).toBe(201);
        await r.abort("failed");
      } else await r.continue();
    },
  );
  await region(page)
    .getByRole("button", { name: "New view", exact: true })
    .click();
  await form(page)
    .getByLabel("View name", { exact: true })
    .fill("Confirmación perdida");
  await form(page)
    .getByRole("button", { name: "Save view", exact: true })
    .click();
  await expect(region(page).getByRole("alert")).toBeVisible();
  await form(page)
    .getByRole("button", { name: "Save view", exact: true })
    .click();
  await expect(form(page)).toHaveCount(0);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM analytics_presets WHERE environment_id=$1 AND name='Confirmación perdida'",
        [env],
      )
    ).rows[0].n,
  ).toBe(1);
  await page.unrouteAll({ behavior: "wait" });
  let release = () => {},
    entered!: () => void;
  const pending = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  await page.route(
    "**/dashboard/environments/*/analytics-presets/*",
    async (r) => {
      if (r.request().method() === "PUT") {
        const response = await r.fetch();
        entered();
        await gate;
        await r.fulfill({ response }).catch(() => {});
      } else await r.continue();
    },
  );
  try {
    await page
      .getByRole("combobox", { name: "Period", exact: true })
      .selectOption("30:days");
    await region(page)
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    await pending;
    await page
      .getByRole("combobox", { name: "Period", exact: true })
      .selectOption("24:hours");
    release();
    await expect(region(page)).toContainText("Unsaved changes");
    await expect(
      page.getByRole("combobox", { name: "Period", exact: true }),
    ).toHaveValue("24:hours");
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
  await page.getByLabel("Environment", { exact: true }).selectOption(empty);
  await page.getByRole("button", { name: "Saved views", exact: true }).click();
  await expect(
    region(page).getByRole("option", { name: /Confirmación perdida/ }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("combobox", { name: "Period", exact: true }),
  ).toHaveValue("24:hours");
});

test("formats real view times, ignores delayed restoration after edits or environment change and prioritizes explicit library video", async ({
  browser,
}) => {
  const context = await browser.newContext({
      timezoneId: "America/Santo_Domingo",
    }),
    page = await context.newPage();
  page.setDefaultTimeout(10000);
  let release = () => {};
  const asset = randomUUID();
  try {
    await login(page);
    const headers = {
      Origin: "http://127.0.0.1:5178",
      "X-CSRF-Token": csrfFor(people[0].token),
    };
    const id = randomUUID(),
      config = {
        version: 1,
        range: "7:days",
        videoId: "course",
        metrics: ["views"],
        sections: ["views"],
        panels: [],
      };
    expect(
      (
        await page.request.post(
          `/dashboard/environments/${env}/analytics-presets`,
          {
            headers,
            data: {
              id,
              name: "Restauración controlada",
              visibility: "personal",
              config,
            },
          },
        )
      ).status(),
    ).toBe(201);
    const bundle = await (
      await page.request.get(`/dashboard/environments/${env}/analytics-presets`)
    ).json();
    expect(
      (
        await page.request.put(
          `/dashboard/environments/${env}/analytics-preferences`,
          {
            headers,
            data: {
              ...bundle.preference,
              active_preset_id: id,
              time_zone: "local",
            },
          },
        )
      ).ok(),
    ).toBe(true);
    await page.reload();
    await page.getByRole("link", { name: "Analytics", exact: true }).click();
    await expect(
      page.getByRole("combobox", { name: "Video", exact: true }),
    ).toHaveValue("course");
    const row = page.getByRole("row").filter({ hasText: "Curso guardado" });
    const local = await row.getByRole("cell").nth(1).innerText();
    await page
      .getByRole("combobox", { name: "Time zone", exact: true })
      .selectOption("UTC");
    await expect(row.getByRole("cell").nth(1)).not.toHaveText(local);
    const stamp = (
      await pool.query(
        "SELECT (projection->>'startedAt')::bigint AS stamp FROM data_views WHERE tenant_id=$1 AND projection->>'videoId'='course'",
        [env],
      )
    ).rows[0].stamp;
    const expected = await page.evaluate(
      (stamp) =>
        new Intl.DateTimeFormat("en-US", {
          dateStyle: "short",
          timeStyle: "short",
          timeZone: "UTC",
        }).format(Number(stamp)),
      stamp,
    );
    await expect(row.getByRole("cell").nth(1)).toHaveText(expected);
    let entered!: () => void, gate: Promise<void>;
    async function hold() {
      const pending = new Promise<void>((r) => (entered = r));
      gate = new Promise<void>((r) => (release = r));
      let once = true;
      await page.route(
        `**/dashboard/environments/${env}/analytics-presets`,
        async (r) => {
          if (once && r.request().method() === "GET") {
            once = false;
            const response = await r.fetch();
            entered();
            await gate;
            await r.fulfill({ response }).catch(() => {});
          } else await r.continue();
        },
      );
      await page.getByRole("link", { name: "Library", exact: true }).click();
      await page.getByRole("link", { name: "Analytics", exact: true }).click();
      await pending;
    }
    await hold();
    await page
      .getByRole("combobox", { name: "Period", exact: true })
      .selectOption("30:days");
    release();
    await expect(
      page.getByRole("combobox", { name: "Time zone", exact: true }),
    ).toBeEnabled();
    await expect(
      page.getByRole("combobox", { name: "Period", exact: true }),
    ).toHaveValue("30:days");
    await page.unrouteAll({ behavior: "wait" });
    await hold();
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    release();
    await page
      .getByRole("button", { name: "Saved views", exact: true })
      .click();
    await expect(region(page)).toContainText("You have no saved views");
    await expect(
      page.getByRole("combobox", { name: "Period", exact: true }),
    ).toHaveValue("24:hours");
    await page.unrouteAll({ behavior: "wait" });
    await pool.query(
      "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration) VALUES($1,$2,$3,'Video explícito','fixture.mp4','ready','fixture/source',1,4)",
      [asset, env, randomUUID()],
    );
    await page.getByLabel("Environment", { exact: true }).selectOption(env);
    await page.getByRole("link", { name: "Library", exact: true }).click();
    await page
      .locator(".asset-row")
      .filter({ hasText: "Video explícito" })
      .click();
    await page
      .getByRole("button", {
        name: "View analytics for this video",
        exact: true,
      })
      .click();
    await expect(
      page.getByRole("combobox", { name: "Time zone", exact: true }),
    ).toBeEnabled();
    await expect(
      page.getByRole("combobox", { name: "Video", exact: true }),
    ).toHaveValue(asset);
    await expect(
      page.getByRole("combobox", { name: "Period", exact: true }),
    ).toHaveValue("24:hours");
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await context.close();
    for (const table of ["job_outbox", "asset_events"])
      await pool.query(`DELETE FROM ${table} WHERE asset_id=$1`, [asset]);
    await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  }
});

const mutationHeaders = (who = 0) => ({
  Origin: "http://127.0.0.1:5178",
  "X-CSRF-Token": csrfFor(people[who].token),
  Cookie: "orilla_session=" + people[who].token,
});
async function prepared(page: Page, name: string, patch: object = {}) {
  page.setDefaultTimeout(10000);
  await login(page);
  await page.getByRole("button", { name: "Saved views", exact: true }).click();
  const config = {
    version: 1,
    range: "24:hours",
    videoId: "course",
    metrics: [
      "views",
      "unique_viewers",
      "playing_time",
      "video_startup_time",
      "rebuffer_percentage",
    ],
    sections: ["activity", "views", "errors"],
    panels: [],
    ...patch,
  };
  const response = await page.request.post(
    `/dashboard/environments/${env}/analytics-presets`,
    {
      headers: mutationHeaders(),
      data: { id: randomUUID(), name, visibility: "team", config },
    },
  );
  expect(response.status()).toBe(201);
  const preset = await response.json();
  await region(page)
    .getByRole("button", { name: "Refresh saved views", exact: true })
    .click();
  await region(page)
    .getByRole("combobox", { name: "Saved view", exact: true })
    .selectOption(preset.id);
  await expect(
    region(page).getByRole("combobox", { name: "Saved view", exact: true }),
  ).toBeEnabled();
  return preset;
}
const presetBody = (p: any, patch: object = {}) => ({
  name: p.name,
  visibility: p.visibility,
  config: p.config,
  version: p.version,
  ...patch,
});
async function remoteWrite(page: Page, p: any, patch: object) {
  const response = await page.request.put(
    `/dashboard/environments/${env}/analytics-presets/${p.id}`,
    { headers: mutationHeaders(2), data: presetBody(p, patch) },
  );
  expect(response.status()).toBe(200);
  return response.json();
}
test("requires reconciliation of a stale draft after manual refresh and after conflict retry", async ({
  page,
}) => {
  const preset = await prepared(page, "Edición concurrente");
  await page
    .getByRole("combobox", { name: "Period", exact: true })
    .selectOption("7:days");
  const other = await remoteWrite(page, preset, {
    name: "Cambio de otra persona",
    config: { ...preset.config, range: "30:days" },
  });
  await region(page)
    .getByRole("button", { name: "Refresh saved views", exact: true })
    .click();
  await expect(
    region(page).getByRole("combobox", { name: "Saved view", exact: true }),
  ).toBeEnabled();
  await expect(
    region(page).getByRole("button", { name: "Save changes", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("combobox", { name: "Period", exact: true }),
  ).toHaveValue("7:days");
  await region(page)
    .getByRole("button", { name: "Keep my draft", exact: true })
    .click();
  await region(page)
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(
    region(page).getByRole("button", { name: "Save changes", exact: true }),
  ).toBeEnabled();
  const current = (
    await (
      await page.request.get(`/dashboard/environments/${env}/analytics-presets`)
    ).json()
  ).data.find((p: any) => p.id === preset.id);
  expect(current.version).toBe(other.version + 1);
  await page
    .getByRole("combobox", { name: "Period", exact: true })
    .selectOption("24:hours");
  await remoteWrite(page, current, {
    config: { ...current.config, range: "30:days" },
  });
  await region(page)
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(
    region(page)
      .getByRole("alert")
      .filter({ hasText: "This view changed since you started" }),
  ).toBeVisible();
  await expect(
    region(page).getByRole("button", { name: "Save changes", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("combobox", { name: "Period", exact: true }),
  ).toHaveValue("24:hours");
});
test("uses the authoritative newer row after a delayed ACK instead of reinserting its stale result", async ({
  page,
}) => {
  const preset = await prepared(page, "ACK antiguo");
  let release = () => {},
    entered!: () => void;
  const committed = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  let saved: any;
  await page.route(
    `**/dashboard/environments/${env}/analytics-presets/${preset.id}`,
    async (r) => {
      if (r.request().method() === "PUT") {
        const response = await r.fetch();
        saved = await response.json();
        entered();
        await gate;
        await r.fulfill({ response }).catch(() => {});
      } else await r.continue();
    },
  );
  try {
    await page
      .getByRole("combobox", { name: "Period", exact: true })
      .selectOption("7:days");
    await region(page)
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    await committed;
    await remoteWrite(page, saved, {
      name: "Versión más reciente",
      config: { ...saved.config, range: "30:days" },
    });
    release();
    await expect(
      region(page).getByRole("option", { name: /Versión más reciente/ }),
    ).toHaveCount(1);
    await expect(
      region(page).getByRole("button", {
        name: "Save changes",
        exact: true,
      }),
    ).toBeDisabled();
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
});
test("does not resurrect a removed view after a delayed ACK even while preference requests are held", async ({
  page,
}) => {
  const preset = await prepared(page, "Eliminada tras confirmar");
  let release = () => {},
    releasePref = () => {},
    entered!: () => void;
  const committed = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r)),
    prefGate = new Promise<void>((r) => (releasePref = r));
  let saved: any;
  await page.route(
    `**/dashboard/environments/${env}/analytics-presets/${preset.id}`,
    async (r) => {
      if (r.request().method() === "PUT") {
        const response = await r.fetch();
        saved = await response.json();
        entered();
        await gate;
        await r.fulfill({ response }).catch(() => {});
      } else await r.continue();
    },
  );
  await page.route("**/analytics-preferences", async (r) => {
    await prefGate;
    await r.continue();
  });
  try {
    await page
      .getByRole("combobox", { name: "Period", exact: true })
      .selectOption("7:days");
    await region(page)
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    await committed;
    expect(
      (
        await page.request.delete(
          `/dashboard/environments/${env}/analytics-presets/${preset.id}`,
          { headers: mutationHeaders(2), data: { version: saved.version } },
        )
      ).status(),
    ).toBe(204);
    release();
    await expect(region(page).getByRole("status")).toContainText(
      /confirmed|available/,
    );
    await expect(
      region(page).getByRole("option", { name: /Eliminada tras confirmar/ }),
    ).toHaveCount(0);
  } finally {
    release();
    releasePref();
    await page.unrouteAll({ behavior: "wait" });
  }
});
test("reveals hidden playback rows when drilling into a real error", async ({
  page,
}) => {
  await pool.query(
    "UPDATE data_views SET projection=jsonb_set(projection,'{errors}',$2::jsonb) WHERE tenant_id=$1 AND projection->>'videoId'='course'",
    [
      env,
      JSON.stringify([
        {
          code: "42",
          message: "Error del curso",
          severity: "fatal",
          businessException: false,
          operational: true,
          occurredAt: Date.now() - 10000,
        },
      ]),
    ],
  );
  await prepared(page, "Solo errores", { sections: ["errors"] });
  await expect(
    page.getByRole("heading", {
      name: "Views",
      exact: true,
      includeHidden: true,
    }),
  ).toHaveCount(0);
  await page
    .getByRole("button", {
      name: "View playbacks with this error",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Views with this error",
      exact: true,
    }),
  ).toBeVisible();
});
test("preserves the video catalog immediately when only presentation choices change", async ({
  page,
}) => {
  await prepared(page, "Catálogo visible");
  const video = page.getByRole("combobox", { name: "Video", exact: true });
  await expect(video.getByRole("option", { name: /Entrevista/ })).toHaveCount(
    1,
  );
  await region(page)
    .getByRole("checkbox", { name: "Estimated viewers", exact: true })
    .uncheck();
  await expect(page.locator(".analytics-statistics dt")).toHaveCount(4);
  await expect(video.getByRole("option", { name: /Entrevista/ })).toHaveCount(
    1,
  );
});
test("shows timezone failure and recovery with the saved-view disclosure closed", async ({
  page,
}) => {
  await login(page);
  const zone = page.getByRole("combobox", {
    name: "Time zone",
    exact: true,
  });
  await expect(zone).toBeEnabled();
  await zone.selectOption("local");
  await expect(zone).toBeEnabled();
  await page.route("**/analytics-preferences", (r) =>
    r.fulfill({
      status: 503,
      json: { message: "Could not save the preference" },
    }),
  );
  await zone.selectOption("UTC");
  await expect(region(page)).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText(
    "Could not save the preference",
  );
  await page.unrouteAll({ behavior: "wait" });
  await page
    .getByRole("button", { name: "Retry preference", exact: true })
    .click();
  await expect(zone).toHaveValue("UTC");
  await expect(page.getByRole("alert")).toHaveCount(0);
});
