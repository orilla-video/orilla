import { selectMainNavigation } from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import { digest } from "../../apps/api/src/modules/identity/session.js";
import { parseCsv } from "../helpers/parse-csv.js";
test("readers download the full usage CSV, retry errors and cancel obsolete exports", async ({
  page,
}) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(7000);
  const org = randomUUID(),
    env = randomUUID(),
    empty = randomUUID(),
    user = randomUUID(),
    session = randomBytes(32).toString("base64url"),
    ids = Array.from({ length: 30 }, () => randomUUID()).sort();
  const downloads: string[] = [],
    calls: Array<{ method: string; env: string | undefined; path: string }> =
      [];
  let release = () => {};
  page.on("download", (d) => downloads.push(d.suggestedFilename()));
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/v1/usage"))
      calls.push({
        method: r.method(),
        env: r.headers()["x-environment-id"],
        path: u.pathname + u.search,
      });
  });
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'CSV de consumo')",
      [org],
    );
    for (const [id, name] of [
      [env, "Principal"],
      [empty, "Vacío"],
    ]) {
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Usage CSV browser fixture')",
        [id],
      );
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
        [id, org, name],
      );
    }
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector de consumo','synthetic')",
      [user, user + "@usage-csv.example.test"],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
      [org, user],
    );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,'unused',now()+interval '1 hour')",
      [digest(session), user],
    );
    for (const [id, i] of ids.map((id, i) => [id, i] as const))
      await pool.query(
        "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,$4,'fixture.mp4','ready','fixture/source',1)",
        [
          id,
          env,
          randomUUID(),
          i === 0
            ? 'Vídeo de prueba, "ñ"'
            : "Video de consumo " + String(i).padStart(2, "0"),
        ],
      );
    await pool.query(
      "UPDATE video_storage_usage SET bytes=CASE WHEN asset_id=$1 THEN 9007199254740993 ELSE 0 END,status='complete',measured_generation=1,measured_started_at=now(),measured_finished_at=now() WHERE asset_id=ANY($2::uuid[])",
      [ids[0], ids.slice(0, 2)],
    );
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
    await selectMainNavigation(page, "Usage");
    const region = page.getByRole("region", {
      name: "Environment usage",
      exact: true,
    });
    await expect(
      region.getByRole("table", { name: "Usage by video", exact: true }),
    ).toBeVisible();
    const exportButton = region.getByRole("button", {
      name: "Export CSV",
      exact: true,
    });
    if ((await exportButton.count()) === 0) {
      await mkdir(".local/usage-csv", { recursive: true });
      await page.screenshot({
        path: ".local/usage-csv/incumbent-desktop.png",
        fullPage: true,
      });
    }
    await expect(exportButton).toBeVisible();
    await region
      .getByRole("button", { name: "Next usage page", exact: true })
      .click();
    await expect(region).toContainText("Page 2");
    const download = page.waitForEvent("download");
    await exportButton.click();
    const file = await download;
    expect(await file.failure()).toBeNull();
    expect(file.suggestedFilename()).toBe("orilla-usage.csv");
    const bytes = await readFile((await file.path())!);
    expect(bytes.subarray(0, 3).toString("hex")).toBe("efbbbf");
    const [header, ...rows] = parseCsv(bytes.toString().replace(/^\uFEFF/, "")),
      index = (key: string) => header.indexOf(key);
    expect(rows).toHaveLength(31);
    expect(rows[0][index("storage_observed_bytes")]).toBe("9007199254740993");
    expect(rows[1][index("title")]).toBe('Vídeo de prueba, "ñ"');
    expect(rows.at(-1)![index("asset_id")]).toBe(ids.at(-1));
    await expect(region.getByRole("status")).toContainText("CSV prepared");
    let fail = true;
    await page.route("**/v1/usage/export.csv?*", async (r) => {
      if (fail) {
        fail = false;
        await r.fulfill({
          status: 503,
          json: { message: "Temporary export failure" },
        });
      } else await r.continue();
    });
    await exportButton.click();
    await expect(region.getByRole("alert")).toContainText("Could not export");
    const retry = page.waitForEvent("download");
    await exportButton.click();
    await retry;
    await expect(region.getByRole("alert")).toHaveCount(0);
    await page.unroute("**/v1/usage/export.csv?*");
    const before = downloads.length;
    let ready!: () => void;
    const pending = new Promise<void>((r) => (ready = r)),
      gate = new Promise<void>((r) => (release = r));
    await page.route("**/v1/usage/export.csv?*", async (r) => {
      const response = await r.fetch();
      ready();
      await gate;
      await r.fulfill({ response }).catch(() => {});
    });
    await exportButton.click();
    await pending;
    await expect(
      region.getByRole("button", { name: "Cancel export", exact: true }),
    ).toBeVisible();
    await region
      .getByRole("button", { name: "Cancel export", exact: true })
      .click();
    release();
    await expect(region.getByRole("status")).toContainText("Export canceled");
    await page.unrouteAll({ behavior: "wait" });
    expect(downloads).toHaveLength(before);
    // A completed old response released after a period change must never download.
    let ready2!: () => void;
    const pending2 = new Promise<void>((r) => (ready2 = r)),
      gate2 = new Promise<void>((r) => (release = r));
    await page.route("**/v1/usage/export.csv?*", async (r) => {
      const response = await r.fetch();
      ready2();
      await gate2;
      await r.fulfill({ response }).catch(() => {});
    });
    await exportButton.click();
    await pending2;
    await region
      .getByRole("combobox", { name: "Usage period", exact: true })
      .selectOption("7:days");
    release();
    await expect(exportButton).toBeEnabled();
    await page.unrouteAll({ behavior: "wait" });
    expect(downloads).toHaveLength(before);
    const last = page.waitForEvent("download");
    await exportButton.click();
    await last;
    expect(
      calls.some(
        (c) =>
          c.path.includes("/export.csv?") &&
          c.path.includes("7%3Adays") &&
          c.env === env,
      ),
    ).toBe(true);
    expect(
      calls
        .filter((c) => c.path.includes("/export.csv"))
        .every(
          (c) => !new URL(c.path, "http://local").searchParams.has("page"),
        ),
    ).toBe(true);
    if (process.env.CAPTURE_USAGE_CSV === "1")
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
        await mkdir("apps/web/.impeccable/review", { recursive: true });
        await page.screenshot({
          path: `apps/web/.impeccable/review/usage-csv-${device}.png`,
          fullPage: true,
        });
        await writeFile(
          `apps/web/.impeccable/review/usage-csv-${device}.json`,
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
    let ready3!: () => void;
    const pending3 = new Promise<void>((r) => (ready3 = r)),
      gate3 = new Promise<void>((r) => (release = r));
    await page.route("**/v1/usage/export.csv?*", async (r) => {
      const response = await r.fetch();
      ready3();
      await gate3;
      await r.fulfill({ response }).catch(() => {});
    });
    const beforeEnvironment = downloads.length;
    await exportButton.click();
    await pending3;
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    release();
    await page.unrouteAll({ behavior: "wait" });
    expect(downloads).toHaveLength(beforeEnvironment);
    await selectMainNavigation(page, "Usage");
    await expect(region).toContainText("There are no videos");
    const emptyDownload = page.waitForEvent("download");
    await exportButton.click();
    const emptyFile = await emptyDownload;
    expect(
      parseCsv(
        (await readFile((await emptyFile.path())!))
          .toString()
          .replace(/^\uFEFF/, ""),
      ),
    ).toHaveLength(2);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
      [env, empty],
    ]);
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [env, empty],
    ]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});
