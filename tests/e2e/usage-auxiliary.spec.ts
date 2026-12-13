import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import { digest } from "../../apps/api/src/modules/identity/session.js";
import { parseCsv } from "../helpers/parse-csv.js";

test("readers distinguish auxiliary input, audio duration, history and unavailable data and export complete CSVv3", async ({
  page,
}) => {
  page.setDefaultTimeout(7000);
  const org = randomUUID(),
    env = randomUUID(),
    empty = randomUUID(),
    user = randomUUID();
  const session = randomBytes(32).toString("base64url");
  const [mixed, textOnly, historical, deleted] = Array.from({ length: 4 }, () =>
    randomUUID(),
  );
  const calls: Array<{ method: string; path: string }> = [];
  const largeBytes = "9007199254740993";
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Usage de pistas')",
      [org],
    );
    for (const [id, name] of [
      [env, "Principal"],
      [empty, "Vacío"],
    ]) {
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Auxiliary usage panel fixture')",
        [id],
      );
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
        [id, org, name],
      );
    }
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector de pistas','synthetic')",
      [user, user + "@auxiliary-panel.example.test"],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
      [org, user],
    );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,'unused',now()+interval '1 hour')",
      [digest(session), user],
    );
    for (const [id, title] of [
      [mixed, "Fuentes mixtas"],
      [textOnly, "Solo subtítulos"],
      [historical, "Audio de hace dos días"],
    ])
      await pool.query(
        "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,$4,'fixture.mp4','ready','fixture/source',1)",
        [id, env, randomUUID(), title],
      );
    await pool.query(
      "INSERT INTO video_ingest_receipts(asset_id,tenant_id,generation,kind,title,accepted_at,accepted_bytes,duration_ms,duration_measured_at) VALUES($1,$2,1,'upload','Fuentes mixtas',now()-interval '5 minutes',1000,2000,now())",
      [mixed, env],
    );
    for (const [asset, type, size, ms, old, title] of [
      [mixed, "audio", "1024", 1250, false, "Fuentes mixtas"],
      [mixed, "audio", "2048", null, false, "Fuentes mixtas"],
      [mixed, "text", "512", null, false, "Fuentes mixtas"],
      [textOnly, "text", "4096", null, false, "Solo subtítulos"],
      [historical, "audio", "8192", 2000, true, "Audio de hace dos días"],
      [deleted, "text", largeBytes, null, false, "Deleted video con pistas"],
    ] as const) {
      const trackId = randomUUID();
      if (asset !== deleted)
        await pool.query(
          "INSERT INTO text_tracks(id,asset_id,track_type,language_code,name,status,is_internal_source) VALUES($1,$2,$3,'es',$1::uuid::text,'ready',false)",
          [trackId, asset, type],
        );
      await pool.query(
        "INSERT INTO track_ingest_receipts(track_id,asset_id,tenant_id,generation,track_type,kind,title,accepted_at,accepted_bytes,duration_ms,duration_measured_at) VALUES($1,$2,$3,1,$4,'url_import',$5,now()-$6::interval,$7,$8,CASE WHEN $8::bigint IS NULL THEN NULL ELSE now() END)",
        [
          trackId,
          asset,
          env,
          type,
          title,
          old ? "2 days" : "5 minutes",
          size,
          ms,
        ],
      );
    }
    await pool.query(
      "INSERT INTO text_tracks(id,asset_id,language_code,name,status,is_internal_source) VALUES($1,$2,'es','Texto sin historia','ready',NULL),($3,$4,'es','Copia interna','ready',true)",
      [randomUUID(), mixed, randomUUID(), historical],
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
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/v1/usage"))
        calls.push({
          method: request.method(),
          path: url.pathname + url.search,
        });
    });
    await page.goto("/");
    await page.getByRole("link", { name: "Usage", exact: true }).click();
    const region = page.getByRole("region", {
      name: "Environment usage",
      exact: true,
    });
    await expect(
      region.getByRole("columnheader", {
        name: "Added tracks",
        exact: true,
      }),
    ).toBeVisible();
    const summary = region
      .locator("dl > div")
      .filter({ has: page.locator("dt", { hasText: "Added tracks" }) });
    const row = (title: string) =>
      region
        .getByRole("row")
        .filter({ has: page.getByRole("cell", { name: title, exact: true }) });
    const auxiliary = (title: string) => row(title).locator("td").nth(5);
    await expect(summary).toContainText("2 audio tracks");
    await expect(summary).toContainText("3 text tracks");
    await expect(summary).toContainText("Known audio duration: 1.25 s");
    await expect(summary).toContainText("1 audio track without duration");
    await expect(summary).toContainText("1 track without history");
    await expect(auxiliary("Fuentes mixtas")).toContainText("3.5 KiB");
    await expect(auxiliary("Fuentes mixtas")).toContainText(
      "1 track without history",
    );
    await expect(auxiliary("Solo subtítulos")).toContainText("1 text track");
    await expect(auxiliary("Solo subtítulos")).not.toContainText(
      "without duration",
    );
    await expect(auxiliary("Solo subtítulos")).not.toContainText(
      "audio duration",
    );
    await expect(auxiliary("Audio de hace dos días")).toContainText(
      "No recorded ingests",
    );
    await expect(auxiliary("Audio de hace dos días")).not.toContainText(
      "without history",
    );
    await expect(region).toContainText("Deleted video");
    await region
      .getByRole("combobox", { name: "Usage period", exact: true })
      .selectOption("7:days");
    await expect(summary).toContainText("3 audio tracks");
    await expect(summary).toContainText("Known audio duration: 3.25 s");
    await expect(summary).toContainText("1 track without history");
    const download = page.waitForEvent("download");
    await region
      .getByRole("button", { name: "Export CSV", exact: true })
      .click();
    const file = await download;
    expect(await file.failure()).toBeNull();
    const [header, ...rows] = parseCsv(
      (await readFile((await file.path())!)).toString().replace(/^\uFEFF/, ""),
    );
    const records = rows.map((row) =>
      Object.fromEntries(header.map((name, index) => [name, row[index]])),
    );
    expect(header).toHaveLength(42);
    expect(records).toHaveLength(5);
    expect(records[0]).toMatchObject({
      schema_version: "orilla.usage.csv.v3",
      auxiliary_ingest_accepted_bytes: String(
        BigInt(largeBytes) + 3584n + 4096n + 8192n,
      ),
      auxiliary_ingest_audio_sources: "3",
      auxiliary_ingest_text_sources: "3",
      auxiliary_ingest_known_audio_duration_ms: "3250",
      auxiliary_ingest_unknown_audio_duration_sources: "1",
      auxiliary_ingest_tracks_without_history: "1",
    });
    expect(records.find((record) => record.asset_id === deleted)).toMatchObject(
      {
        title: "Deleted video con pistas",
        asset_status: "deleted",
        auxiliary_ingest_accepted_bytes: largeBytes,
      },
    );
    expect(
      calls.some(
        (call) =>
          call.path.includes("/export.csv?") &&
          new URL(call.path, "http://local").searchParams.get("schema") ===
            "v3",
      ),
    ).toBe(true);
    if (process.env.CAPTURE_USAGE_AUXILIARY === "1") {
      await mkdir("apps/web/.impeccable/review", { recursive: true });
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
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        await page.screenshot({
          path: `apps/web/.impeccable/review/usage-auxiliary-${device}.png`,
          fullPage: true,
        });
        await writeFile(
          `apps/web/.impeccable/review/usage-auxiliary-${device}.json`,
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
    // Older responses can omit a row field independently from summary support.
    let omitSummary = false;
    await page.route("**/v1/usage?*", async (route) => {
      const response = await route.fetch(),
        body = await response.json();
      if (omitSummary) delete body.data.auxiliary_ingest;
      for (const asset of body.data.assets)
        if (omitSummary || asset.asset_id === mixed)
          delete asset.auxiliary_ingest;
      await route.fulfill({ response, json: body });
    });
    await region
      .getByRole("button", { name: "Refresh usage", exact: true })
      .click();
    await expect(auxiliary("Fuentes mixtas")).toContainText("Unavailable");
    await expect(summary).toContainText("3 audio tracks");
    omitSummary = true;
    await region
      .getByRole("button", { name: "Refresh usage", exact: true })
      .click();
    await expect(summary).toContainText("Unavailable");
    await expect(summary).not.toContainText("0 audio tracks");
    await expect(region).toContainText(
      "The server does not report usage for added tracks.",
    );
    await page.unrouteAll({ behavior: "wait" });
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    await page.getByRole("link", { name: "Usage", exact: true }).click();
    await expect(region).toContainText("There are no videos");
    await expect(summary).toContainText("No recorded ingests");
    await expect(region).not.toContainText("Fuentes mixtas");
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  } finally {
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
