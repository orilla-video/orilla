import { selectAnalyticsView } from "./fixtures/analytics-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PutObjectCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { pool } from "../../packages/core/infrastructure/db.js";
import { s3 } from "../../packages/core/infrastructure/storage.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { ingestData } from "../../apps/api/src/modules/analytics/ingest.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";

test("viewers inspect real maps, partial coverage, cold moments and an authorized seek preview without recording it", async ({
  page,
}) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(8000);
  const org = randomUUID(),
    env = randomUUID(),
    empty = randomUUID(),
    user = randomUUID(),
    asset = randomUUID(),
    playback = randomUUID(),
    unknown = randomUUID(),
    key = "chart-fixture-" + randomUUID(),
    email = user + "@engagement-browser.example.test",
    password = "Engagement browser fixture123!";
  const prefix = "engagement-browser/" + env,
    objects: string[] = [];
  let dir: string | undefined,
    releaseLoad = () => {},
    releaseOld = () => {};
  const loadGate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  const seed = async (
    videoId: string,
    ranges: string | undefined,
    duration = 12000,
  ) => {
    const now = Date.now(),
      id = randomUUID();
    await ingestData({
      metadata: { transmission_timestamp: now },
      events: [
        {
          ake: key,
          xid: id,
          xsqno: 1,
          uti: now,
          xst: now - 5000,
          e: "viewstart",
          vid: videoId,
          vtt:
            videoId === asset
              ? "Guía de inicio"
              : videoId === unknown
                ? "Sin rangos"
                : "Video largo",
          vasid: asset,
          vpbid: playback,
          vsodu: duration,
          ...(ranges === undefined ? {} : { vpbrg: ranges }),
        },
      ],
    });
    return (
      await pool.query(
        "UPDATE data_views SET finalized_at=now(),correction_deadline_at=now()+interval '1 hour' WHERE tenant_id=$1 AND sdk_view_id=$2 RETURNING id",
        [env, id],
      )
    ).rows[0].id as string;
  };
  const capture = async (state: string) => {
    if (process.env.CAPTURE_DATA_ENGAGEMENT_UI !== "1") return;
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
        path: `apps/web/.impeccable/review/data-engagement-${state}-${device}.png`,
        fullPage: true,
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Data engagement browser fixture')",
      [org],
    );
    for (const [id, name] of [
      [env, "Principal"],
      [empty, "Vacío"],
    ]) {
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Data engagement browser fixture')",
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
      [randomUUID(), env, key],
    );
    await pool.query(
      "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,mux_managed,variants) VALUES($1,$2,$3,'Guía de inicio','fixture.mp4','ready','engagement-fixture',1,12,true,$4)",
      [
        asset,
        env,
        playback,
        JSON.stringify([
          { name: "180p", width: 320, height: 180, bandwidth: 500000 },
        ]),
      ],
    );
    for (let i = 0; i < 5; i++)
      await seed(asset, '["0:2000","8000:10000","0:1000"]');
    await seed(asset, undefined);
    await seed(unknown, undefined);
    await page.goto("/");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByLabel("Environment", { exact: true }).selectOption(env);
    await page.getByRole("link", { name: "Analytics", exact: true }).click();
    await selectAnalyticsView(page, "Engagement map");
    const region = page.getByRole("region", {
      name: "Engagement map",
      exact: true,
    });
    await expect(region).toContainText("Select a video");
    let first = true;
    await page.route(
      "**/v1/data/engagement/videos/**/heatmap?*",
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
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption(asset);
    await expect(
      region.getByText("Loading map…", { exact: true }),
    ).toBeVisible();
    releaseLoad();
    await expect(region.getByRole("alert")).toContainText("Could not load");
    await region
      .getByRole("button", { name: "Retry map", exact: true })
      .click();
    await page.unrouteAll({ behavior: "wait" });
    await expect(region).toContainText("5 of 6 views");
    await expect(region).toContainText("Partial coverage");
    await expect(
      region.getByRole("img", {
        name: "Intensity by video segment",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      region.getByRole("button", { name: "Watch from 0:08", exact: true }),
    ).toBeVisible();
    await capture("intensity");
    await region
      .getByRole("combobox", { name: "Map measurement", exact: true })
      .selectOption("retention");
    await expect(
      region.getByRole("img", {
        name: "Reach by video segment",
        exact: true,
      }),
    ).toBeVisible();
    await region
      .getByRole("combobox", { name: "Show highlights", exact: true })
      .selectOption("asc");
    await expect(
      region.getByRole("table", { name: "Least-watched moments", exact: true }),
    ).toContainText("0:02");
    await capture("reach");
    await region.getByText("View segment values", { exact: true }).click();
    const values = region.getByRole("table", {
      name: "Map values by segment",
      exact: true,
    });
    await expect(values.getByRole("row")).toHaveCount(13);
    await expect(values.getByRole("row").nth(1)).toContainText("2");
    await expect(values.getByRole("row").nth(1)).toContainText("100");
    const refreshedMap = page.waitForResponse(
      (response) =>
        response.url().includes("/heatmap?") &&
        response.request().method() === "GET",
    );
    await region
      .getByRole("button", { name: "Refresh map", exact: true })
      .click();
    await refreshedMap;
    await expect(values).toBeVisible();
    await region
      .getByRole("combobox", { name: "Show highlights", exact: true })
      .selectOption("desc");
    // Serve actual encoded HLS through the native signed proxy for reader preview.
    dir = await mkdtemp(join(tmpdir(), "engagement-chart-media-"));
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=24",
      "-t",
      "12",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "1",
      "-g",
      "48",
      "-sc_threshold",
      "0",
      "-an",
      "-f",
      "hls",
      "-hls_time",
      "2",
      "-hls_playlist_type",
      "vod",
      "-hls_segment_type",
      "fmp4",
      "-hls_fmp4_init_filename",
      "init.mp4",
      "-hls_segment_filename",
      join(dir, "segment-%d.m4s"),
      join(dir, "master.m3u8"),
    ]);
    const files = await readdir(dir);
    for (const file of files) {
      const object = prefix + "/" + file;
      await s3.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: object,
          Body: await readFile(join(dir, file)),
          ContentType: file.endsWith(".m3u8")
            ? "application/vnd.apple.mpegurl"
            : "video/mp4",
        }),
      );
      objects.push(object);
    }
    await pool.query(
      "UPDATE assets SET output_prefix=$2,output_files=$3 WHERE id=$1",
      [asset, prefix, JSON.stringify(files)],
    );
    await region
      .getByRole("button", { name: "Watch from 0:08", exact: true })
      .click();
    const preview = region.getByRole("region", {
        name: "Highlight preview",
        exact: true,
      }),
      media = preview.locator("video");
    await expect(preview).toBeVisible();
    await expect
      .poll(() => media.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(7.8);
    await expect
      .poll(() => media.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(2);
    await media.evaluate(async (v: HTMLVideoElement) => {
      v.muted = true;
      await v.play();
    });
    await expect
      .poll(() =>
        media.evaluate(
          (v: HTMLVideoElement) => v.getVideoPlaybackQuality().totalVideoFrames,
        ),
      )
      .toBeGreaterThan(0);
    await media.evaluate((v: HTMLVideoElement) => v.pause());
    await preview
      .getByRole("button", { name: "Close preview", exact: true })
      .click();
    await expect(
      region.getByRole("button", { name: "Watch from 0:08", exact: true }),
    ).toBeFocused();
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM data_views WHERE tenant_id=$1 AND projection->>'videoId'=$2",
          [env, asset],
        )
      ).rows[0].n,
    ).toBe(6);
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption(unknown);
    await expect(region).toContainText("There are no usable playback ranges");
    await expect(region.getByRole("img")).toHaveCount(0);
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption(asset);
    const conflict = await seed(asset, "[]", 24000);
    await region
      .getByRole("button", { name: "Refresh map", exact: true })
      .click();
    await expect(region.getByRole("alert")).toContainText(
      "different durations",
    );
    await pool.query("DELETE FROM data_views WHERE id=$1", [conflict]);
    await region
      .getByRole("button", { name: "Retry map", exact: true })
      .click();
    await expect(region).toContainText("5 of 6 views");
    await pool.query(
      "DELETE FROM data_views WHERE tenant_id=$1 AND projection->>'videoId'=$2",
      [env, asset],
    );
    await region
      .getByRole("button", { name: "Refresh map", exact: true })
      .click();
    await expect(region).toContainText("There are no completed views");
    for (const id of [".", "..", "%2E", "_"])
      for (let i = 0; i < 5; i++) await seed(id, '["0:250","700:1001"]', 1001);
    await page
      .getByRole("button", { name: "Refresh analytics", exact: true })
      .click();
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption("_");
    await expect(region).toContainText("5 of 5 views");
    await region.getByText("View segment values", { exact: true }).click();
    await expect(
      values.getByRole("row").nth(1).getByRole("cell").nth(1),
    ).toHaveText("0:00.100");
    await expect(
      values.getByRole("row").last().getByRole("cell").nth(1),
    ).toHaveText("0:01.001");
    await expect(
      region.getByRole("table", { name: "Most-watched moments", exact: true }),
    ).toContainText("0:00.200");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(values).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const id of [".", "..", "%2E", "_"]) {
      await page
        .getByRole("combobox", { name: "Video", exact: true })
        .selectOption(id);
      await expect(region).toContainText("5 of 5 views");
      await expect(region.getByRole("img")).toBeVisible();
    }
    const long = "long-video-" + randomUUID();
    for (let i = 0; i < 5; i++) await seed(long, '["0:2000"]', 36000);
    await page
      .getByRole("button", { name: "Refresh analytics", exact: true })
      .click();
    await page
      .getByRole("combobox", { name: "Video", exact: true })
      .selectOption(long);
    await region.getByText("View segment values", { exact: true }).click();
    await expect(values.getByRole("row")).toHaveCount(26);
    await region
      .getByRole("button", { name: "Next values page", exact: true })
      .click();
    await expect(values.getByRole("row")).toHaveCount(12);
    await expect(
      region.getByRole("button", { name: "Previous values page", exact: true }),
    ).toBeVisible();
    const refreshedPage = page.waitForResponse(
      (response) =>
        response.url().includes("/heatmap?") &&
        response.request().method() === "GET",
    );
    await region
      .getByRole("button", { name: "Refresh map", exact: true })
      .click();
    await refreshedPage;
    await expect(values).toBeVisible();
    await expect(values.getByRole("row")).toHaveCount(12);
    let readyOld!: () => void;
    const oldReady = new Promise<void>((resolve) => {
        readyOld = resolve;
      }),
      oldGate = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
    let old = true;
    await page.route(
      "**/v1/data/engagement/videos/**/heatmap?*",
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
      .getByRole("button", { name: "Refresh map", exact: true })
      .click();
    await oldReady;
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    await selectAnalyticsView(page, "Engagement map");
    await expect(region).toContainText("Select a video");
    releaseOld();
    await expect(region.getByRole("img")).toHaveCount(0);
  } finally {
    releaseLoad();
    releaseOld();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    if (objects.length)
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: config.bucket,
          Delete: { Objects: objects.map((Key) => ({ Key })) },
        }),
      );
    if (dir) await rm(dir, { recursive: true, force: true });
    await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [env, empty],
    ]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});
