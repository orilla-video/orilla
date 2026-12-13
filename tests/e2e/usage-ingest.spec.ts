import { selectMainNavigation } from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import { digest } from "../../apps/api/src/modules/identity/session.js";
import { parseCsv } from "../helpers/parse-csv.js";
test("readers inspect recorded primary input coverage and export CSVv3 in the selected scope", async ({
  page,
}) => {
  const org = randomUUID(),
    env = randomUUID(),
    empty = randomUUID(),
    user = randomUUID(),
    session = randomBytes(32).toString("base64url"),
    ids = [randomUUID(), randomUUID(), randomUUID()],
    calls: string[] = [];
  page.setDefaultTimeout(7000);
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Entrada de videos')",
      [org],
    );
    for (const [id, name] of [
      [env, "Principal"],
      [empty, "Vacío"],
    ]) {
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Ingest usage browser fixture')",
        [id],
      );
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
        [id, org, name],
      );
    }
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector de entrada','synthetic')",
      [user, user + "@usage-ingest.example.test"],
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
          ["Entrada medida", "Pending de duración", "Histórico sin registro"][
            i
          ],
        ],
      );
    await pool.query(
      "INSERT INTO video_ingest_receipts(asset_id,tenant_id,generation,kind,title,accepted_at,accepted_bytes,duration_ms,duration_measured_at) VALUES($1,$3,1,'upload','Entrada medida',now()-interval '5 minutes',1048576,1250,now()),($2,$3,1,'url_import','Pending de duración',now()-interval '2 days',2048,NULL,NULL)",
      [ids[0], ids[1], env],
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
    page.on("request", (r) => {
      if (new URL(r.url()).pathname.startsWith("/v1/usage"))
        calls.push(r.method());
    });
    await page.goto("/");
    await selectMainNavigation(page, "Usage");
    const region = page.getByRole("region", {
      name: "Environment usage",
      exact: true,
    });
    await expect(
      region.getByRole("columnheader", {
        name: "Recorded ingest",
        exact: true,
      }),
    ).toBeVisible();
    await expect(region).toContainText("1 primary source");
    await expect(region).toContainText("1.25 s");
    await expect(region).toContainText("1 video without ingest history");
    await expect(
      region.getByRole("cell", { name: "No history", exact: true }),
    ).toHaveCount(1);
    await region
      .getByRole("combobox", { name: "Usage period", exact: true })
      .selectOption("7:days");
    await expect(region).toContainText("2 primary sources");
    await expect(region).toContainText("1 without duration");
    await expect(region).toContainText("Internal clips");
    const download = page.waitForEvent("download");
    await region
      .getByRole("button", { name: "Export CSV", exact: true })
      .click();
    const file = await download;
    expect(await file.failure()).toBeNull();
    const [header, ...rows] = parseCsv(
        (await readFile((await file.path())!))
          .toString()
          .replace(/^\uFEFF/, ""),
      ),
      summary = Object.fromEntries(header.map((key, i) => [key, rows[0][i]]));
    expect(header).toHaveLength(42);
    expect(rows).toHaveLength(4);
    expect(summary).toMatchObject({
      schema_version: "orilla.usage.csv.v3",
      ingest_accepted_bytes: "1050624",
      ingest_accepted_sources: "2",
      ingest_known_duration_ms: "1250",
      ingest_unknown_duration_sources: "1",
      ingest_assets_without_history: "1",
    });
    if (process.env.CAPTURE_USAGE_INGEST === "1")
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
          path: `apps/web/.impeccable/review/usage-ingest-${device}.png`,
          fullPage: true,
        });
        await writeFile(
          `apps/web/.impeccable/review/usage-ingest-${device}.json`,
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
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    await selectMainNavigation(page, "Usage");
    await expect(region).toContainText("No recorded ingests");
    await expect(region).not.toContainText("Histórico sin registro");
    expect(calls.every((method) => method === "GET")).toBe(true);
  } finally {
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
