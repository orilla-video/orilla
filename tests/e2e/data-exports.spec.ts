import { selectAnalyticsView } from "./fixtures/analytics-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID, createHash } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";
import { ingestData } from "../../apps/api/src/modules/analytics/ingest.js";
import { parseCsv } from "../helpers/parse-csv.js";

test("daily exports run through the live scheduler/worker and download real all-video CSV with reader access and isolated UI states", async ({
  page,
}) => {
  page.setDefaultTimeout(8000);
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame())
      console.log("Main navigation:", new URL(frame.url()).pathname);
  });
  page.on("response", (response) => {
    if (response.status() === 401)
      console.log("Unauthorized response:", new URL(response.url()).pathname);
  });
  const org = randomUUID(),
    env = randomUUID(),
    empty = randomUUID(),
    user = randomUUID(),
    email = "exports-browser-" + randomUUID() + "@example.test",
    password = "Export browser fixture123!",
    key = randomUUID(),
    date = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const time = Date.parse(date + "T12:00:00Z"),
    requestPaths: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  const login = async () => {
    await page.goto("/");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("link", { name: "Analytics", exact: true }).click();
  };
  const capture = async (state: string) => {
    if (process.env.CAPTURE_DATA_EXPORTS_UI !== "1") return;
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
        path: `apps/web/.impeccable/review/data-exports-${state}-${device}.png`,
        fullPage: true,
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Data view export browser')",
      [org],
    );
    for (const [id, name] of [
      [env, "Principal"],
      [empty, "Sin views"],
    ]) {
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Data view export browser')",
        [id],
      );
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
        [id, org, name],
      );
    }
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector de analítica',$3)",
      [user, email, await hashPassword(password)],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
      [org, user],
    );
    await pool.query(
      "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Web')",
      [randomUUID(), env, key],
    );
    await login();
    await page.getByLabel("Environment", { exact: true }).selectOption(env);
    await page.route("**/v1/data/exports/views", async (route) => {
      requestPaths.push(new URL(route.request().url()).search);
      if (!held) {
        held = true;
        await gate;
      }
      await route.continue();
    });
    await selectAnalyticsView(page, "Export views");
    const section = page.getByRole("region", {
      name: "Daily exports",
      exact: true,
    });
    await expect(
      section.getByText("Loading exports…", { exact: true }),
    ).toBeVisible();
    release();
    await expect(
      section.getByText("There are no daily files yet.", { exact: true }),
    ).toBeVisible();
    await expect(section).toContainText("All videos in the environment");
    await capture("empty");
    for (const [video, title] of [
      ["clase", "Clase exportada"],
      ["entrevista", "Entrevista exportada"],
    ]) {
      const id = randomUUID();
      await ingestData({
        metadata: { transmission_timestamp: Date.now() },
        events: [
          {
            env_key: key,
            view_id: id,
            video_id: video,
            video_title: title,
            view_sequence_number: 1,
            viewer_time: time,
            event: "play",
          },
          {
            env_key: key,
            view_id: id,
            video_id: video,
            video_title: title,
            view_sequence_number: 2,
            viewer_time: time + 2000,
            event: "viewend",
            view_watch_time: 2000,
            view_playing_time_ms_cumulative: 1900,
            view_time_to_first_frame: 100,
          },
        ],
      });
    }
    await pool.query(
      "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1",
      [env],
    );
    await pool.query(
      "UPDATE data_view_exports SET next_attempt_at=now()+interval '5 minutes' WHERE tenant_id=$1",
      [env],
    );
    await section
      .getByRole("button", { name: "Refresh exports", exact: true })
      .click();
    const row = section
      .getByRole("row")
      .filter({ has: page.getByText(date, { exact: true }) });
    await expect(row).toContainText("Queued");
    await expect(
      row.getByRole("button", { name: "Download CSV", exact: true }),
    ).toHaveCount(0);
    await pool.query(
      "UPDATE data_view_exports SET next_attempt_at=now() WHERE tenant_id=$1",
      [env],
    );
    // Neither the renderer nor dispatcher is called here: the real API timer and worker must publish this file.
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT status FROM data_view_exports WHERE tenant_id=$1 AND export_date=$2",
              [env, date],
            )
          ).rows[0]?.status,
        { timeout: 65000, intervals: [500, 1000, 2000] },
      )
      .toBe("ready");
    await section
      .getByRole("button", { name: "Refresh exports", exact: true })
      .click();
    await expect(row).toContainText("Available");
    await page
      .getByRole("combobox", { name: "Period", exact: true })
      .selectOption("7:days");
    await expect(
      page
        .getByRole("combobox", { name: "Video", exact: true })
        .getByRole("option", { name: "Clase exportada · clase", exact: true }),
    ).toHaveCount(1);
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("clase");
    await expect(row).toContainText("2");
    await expect(section).toContainText(
      "analytics filters do not affect these files",
    );
    const downloadEvent = page.waitForEvent("download");
    await row
      .getByRole("button", { name: "Download CSV", exact: true })
      .click();
    const download = await downloadEvent;
    expect(await download.failure()).toBeNull();
    const bytes = await readFile((await download.path())!),
      [header, ...values] = parseCsv(gunzipSync(bytes).toString());
    const records = values.map((r) =>
      Object.fromEntries(header.map((key, i) => [key, r[i]])),
    );
    expect(records.map((r) => r.video_id).sort()).toEqual([
      "clase",
      "entrevista",
    ]);
    expect(
      records.every(
        (r) =>
          r.environment_id === env &&
          r.view_playing_time === "1900" &&
          /^[a-f0-9]{64}$/.test(r.orilla_view_revision),
      ),
    ).toBe(true);
    const stored = (
      await pool.query(
        "SELECT f.* FROM data_view_export_files f JOIN data_view_exports e ON e.published_file_id=f.id WHERE e.tenant_id=$1",
        [env],
      )
    ).rows[0];
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      stored.sha256,
    );
    expect(download.suggestedFilename()).toBe(
      `orilla-video-views-${date}-${stored.id}.csv.gz`,
    );
    await expect(row).toContainText(stored.id.slice(0, 8));
    await capture("ready");
    // The button must discover a fresh link; it cannot reuse a grant left in the DOM.
    let downloads = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/data-export/")) {
        downloads++;
        expect(request.headers().authorization).toBeUndefined();
      }
    });
    await page.route("**/v1/data/exports/views", (route) =>
      route.fulfill({
        status: 503,
        json: { message: "Exportaciones temporalmente no disponibles." },
      }),
    );
    await row
      .getByRole("button", { name: "Download CSV", exact: true })
      .click();
    await expect(section.getByRole("alert")).toContainText(
      "Exportaciones temporalmente no disponibles",
    );
    expect(downloads).toBe(0);
    await page.unroute("**/v1/data/exports/views");
    await section
      .getByRole("button", { name: "Refresh exports", exact: true })
      .click();
    await expect(section.getByRole("alert")).toHaveCount(0);
    await pool.query(
      "UPDATE data_view_exports SET requested_generation=requested_generation+1,status='errored',error_code='EXPORT_FAILED',next_attempt_at=now()+interval '1 hour' WHERE tenant_id=$1",
      [env],
    );
    await section
      .getByRole("button", { name: "Refresh exports", exact: true })
      .click();
    await expect(row).toContainText("Refresh failed");
    await expect(
      row.getByRole("button", { name: "Download CSV", exact: true }),
    ).toBeEnabled();
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    await expect(
      page.getByRole("heading", { name: "Daily exports", exact: true }),
    ).toHaveCount(0);
    await selectAnalyticsView(page, "Export views");
    await expect(
      section.getByText("There are no daily files yet.", { exact: true }),
    ).toBeVisible();
    await expect(section.getByText(date, { exact: true })).toHaveCount(0);
    expect(requestPaths.every((query) => query === "")).toBe(true);
  } catch (error) {
    console.log(
      "Visible headings:",
      await page.getByRole("heading").allTextContents(),
    );
    console.log(
      "Visible actions:",
      await page.getByRole("button").allTextContents(),
    );
    throw error;
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [env, empty],
    ]);
    await deletePrefix("data-view-exports/" + env + "/");
    await pool.query(
      "DELETE FROM data_view_export_files WHERE tenant_id=ANY($1::uuid[])",
      [[env, empty]],
    );
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});
