import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { digest } from "../../apps/api/src/modules/identity/session.js";

test("shared React player preserves one view through renewal and records a new playback identity separately", async ({
  page,
}) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(10000);
  const tenant = randomUUID(),
    fixtureAsset = randomUUID(),
    readToken = randomUUID(),
    readSecret = randomUUID(),
    key = "browser-core-" + randomUUID(),
    dir = await mkdtemp(join(tmpdir(), "orilla-data-media-"));
  let release!: () => void,
    released = false,
    missingRequests = 0;
  const gate = new Promise<void>((resolve) => {
    release = () => {
      released = true;
      resolve();
    };
  });
  const server = createServer(async (req, res) => {
    const file = new URL(req.url!, "http://local").pathname.slice(1);
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (!/^(master\.m3u8|init\.mp4|segment-\d+\.m4s)$/.test(file)) {
      missingRequests++;
      res.statusCode = 404;
      return res.end();
    }
    if (/^segment-/.test(file) && file !== "segment-0.m4s" && !released)
      await gate;
    try {
      res.setHeader(
        "Content-Type",
        file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4",
      );
      res.end(await readFile(join(dir, file)));
    } catch {
      res.statusCode = 404;
      res.end();
    }
  });
  try {
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Player analytics browser')",
      [tenant],
    );
    await pool.query(
      "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Player')",
      [randomUUID(), tenant, key],
    );
    await pool.query(
      "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,ARRAY['data:read'])",
      [readToken, tenant, digest(readSecret)],
    );
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "36",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "1",
      "-g",
      "144",
      "-sc_threshold",
      "0",
      "-c:a",
      "aac",
      "-f",
      "hls",
      "-hls_time",
      "6",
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
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as { port: number }).port;
    const external: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && new URL(r.url()).port !== "4321")
        external.push(new URL(r.url()).origin);
    });
    await page.goto(
      "/@fs" +
        process.cwd() +
        "/tests/e2e/fixtures/player-react.html?token=must-not-beacon",
    );
    await page.waitForFunction(() => Boolean(window.playerHarness));
    const descriptor = {
      url: `http://127.0.0.1:${port}/master.m3u8?token=must-not-persist`,
      playbackId: "logical-video",
      analytics: {
        collectionKey: key,
        collectionDomain: "localhost:4321",
        videoId: "external-real-media",
        assetId: fixtureAsset,
        videoTitle: "Reproducción real",
      },
    };
    await page.evaluate(
      (d) => window.playerHarness.setDescriptor(d),
      descriptor,
    );
    const video = page.locator("video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(3);
    await video.evaluate(async (v: HTMLVideoElement) => {
      v.muted = true;
      v.playbackRate = 2;
      await v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(1.5);
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    const projection = async () =>
      (
        await pool.query(
          "SELECT projection FROM data_views WHERE tenant_id=$1",
          [tenant],
        )
      ).rows[0]?.projection;
    await expect
      .poll(async () => (await projection())?.playingTimeMs, { timeout: 15000 })
      .toBeGreaterThan(500);
    const before = await projection();
    expect(before.playingTimeMs).toBeLessThan(2000);
    const pausedTime = await video.evaluate(
      (v: HTMLVideoElement) => v.currentTime,
    );
    await page.evaluate((d) => window.playerHarness.setDescriptor(d), {
      ...descriptor,
      url: descriptor.url + "&renewed=1",
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(3);
    await expect
      .poll(() =>
        video.evaluate(
          (v: HTMLVideoElement, t: number) => Math.abs(v.currentTime - t),
          pausedTime,
        ),
      )
      .toBeLessThan(0.3);
    expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
    await video.evaluate((v: HTMLVideoElement) => {
      v.currentTime = 1;
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.seeking))
      .toBe(false);
    await video.evaluate(async (v: HTMLVideoElement) => {
      await v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), {
        timeout: 15000,
      })
      .toBeGreaterThan(5.5);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), {
        timeout: 15000,
      })
      .toBeLessThan(3);
    await new Promise((resolve) => setTimeout(resolve, 900));
    release();
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), {
        timeout: 15000,
      })
      .toBeGreaterThan(7);
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    await expect
      .poll(async () => (await projection())?.rebufferTimeMs, {
        timeout: 15000,
      })
      .toBeGreaterThanOrEqual(500);
    await expect
      .poll(async () => (await projection())?.seekCount, { timeout: 15000 })
      .toBe(1);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM data_views WHERE tenant_id=$1",
          [tenant],
        )
      ).rows[0].n,
    ).toBe(1);
    await video.evaluate(async (v: HTMLVideoElement) => {
      await v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(8);
    await video.evaluate((v: HTMLVideoElement) => {
      v.currentTime = 15;
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.seeking))
      .toBe(false);
    await video.evaluate(async (v: HTMLVideoElement) => {
      await v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(16.2);
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT engagement FROM data_views WHERE tenant_id=$1",
              [tenant],
            )
          ).rows[0]?.engagement?.ranges?.some(
            ([start, end]: number[]) => start >= 14500 && end > 16000,
          ),
        { timeout: 15000 },
      )
      .toBe(true);
    const watched = (
      await pool.query("SELECT engagement FROM data_views WHERE tenant_id=$1", [
        tenant,
      ])
    ).rows[0].engagement.ranges as number[][];
    expect(
      watched.every(([start, end]) => end <= 10000 || start >= 14000),
    ).toBe(true);
    // The same actual 2x/paused/seek/buffer/renewal session must conserve its
    // counter in subview intervals. A bare media playlist has no declared FPS
    // or NAME: keep those unknown instead of deriving them from the source URL.
    const subview = (
      await pool.query(
        "SELECT id,projection,subviews FROM data_views WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0];
    expect(subview.subviews.status).toBe("ready");
    expect(subview.subviews.playingTimeMs).toBeCloseTo(
      subview.projection.playingTimeMs,
      6,
    );
    expect(
      subview.subviews.placedPlayingTimeMs +
        subview.subviews.unplacedPlayingTimeMs,
    ).toBeCloseTo(subview.subviews.playingTimeMs, 6);
    const subviewTotals = (
      await pool.query(
        "SELECT subview_type,sum(playing_ms)::double precision AS ms FROM data_subviews WHERE view_id=$1 GROUP BY subview_type",
        [subview.id],
      )
    ).rows;
    expect(subviewTotals).toHaveLength(2);
    for (const total of subviewTotals)
      expect(total.ms).toBeCloseTo(subview.subviews.placedPlayingTimeMs, 6);
    const subviewQuality = (
      await pool.query(
        "SELECT attrs,playing_ms FROM data_subviews WHERE view_id=$1 AND subview_type='rendition'",
        [subview.id],
      )
    ).rows;
    expect(
      subviewQuality.some(
        (r) => r.attrs.video_source_height === 180 && r.playing_ms > 0,
      ),
    ).toBe(true);
    expect(
      subviewQuality.every(
        (r) =>
          r.attrs.video_source_fps == null &&
          r.attrs.video_source_rendition_name == null,
      ),
    ).toBe(true);
    // Finalization is controlled here; media decoding, SDK ranges and HTTP query are real.
    await pool.query(
      "UPDATE data_views SET finalized_at=now(),correction_deadline_at=now()+interval '1 hour' WHERE tenant_id=$1",
      [tenant],
    );
    const queried = await fetch(
      "http://127.0.0.1:4321/data/v1/engagement/videos/external-real-media/heatmap",
      {
        headers: {
          authorization:
            "Basic " +
            Buffer.from(readToken + ":" + readSecret).toString("base64"),
        },
      },
    );
    expect(queried.status).toBe(200);
    const heatmap = await queried.json();
    expect(heatmap.orilla.eligible_views).toBe(1);
    expect(heatmap.data.heatmap.slice(10, 14)).toEqual([0, 0, 0, 0]);
    await page.evaluate((d) => window.playerHarness.setDescriptor(d), {
      ...descriptor,
      url: `http://127.0.0.1:${port}/missing.m3u8`,
    });
    await expect
      .poll(async () => (await projection())?.hasFatalError, { timeout: 25000 })
      .toBe(true);
    const events = (
      await pool.query("SELECT payload FROM data_events WHERE tenant_id=$1", [
        tenant,
      ])
    ).rows;
    expect(
      events.some(({ payload }) => payload.video_asset_id === fixtureAsset),
    ).toBe(true);
    expect(
      events.some(
        ({ payload }) => payload.video_playback_id === "logical-video",
      ),
    ).toBe(true);
    const engagement = (
      await pool.query("SELECT engagement FROM data_views WHERE tenant_id=$1", [
        tenant,
      ])
    ).rows[0].engagement;
    expect(engagement).toMatchObject({
      version: 1,
      status: "ready",
      assetId: fixtureAsset,
      playbackId: "logical-video",
      videoId: "external-real-media",
    });
    expect(engagement.ranges.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toMatch(
      /must-not-beacon|must-not-persist|token=/,
    );
    await page.evaluate((d) => window.playerHarness.setDescriptor(d), {
      ...descriptor,
      playbackId: "another-logical-video",
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(3);
    await video.evaluate(async (v: HTMLVideoElement) => {
      v.muted = true;
      await v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(1);
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM data_views WHERE tenant_id=$1",
              [tenant],
            )
          ).rows[0].n,
        { timeout: 15000 },
      )
      .toBe(2);
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM data_views WHERE tenant_id=$1 AND engagement->>'playbackId'='another-logical-video' AND engagement->>'status'='ready'",
              [tenant],
            )
          ).rows[0].n,
        { timeout: 15000 },
      )
      .toBe(1);
    expect(external).toEqual([]);
  } catch (error) {
    console.log(
      "Analytics diagnostic",
      { missingRequests },
      await page.evaluate(() => {
        const v = window.playerHarness?.mediaNode;
        return v
          ? {
              tag: v.tagName,
              time: v.currentTime,
              ready: v.readyState,
              paused: v.paused,
              error: v.error?.code,
              callbacks: window.playerHarness.playbackErrors,
            }
          : null;
      }),
      (
        await pool.query(
          "SELECT payload->>'event' AS event,payload->>'player_playhead_time' AS playhead,payload->>'view_playing_time_ms_cumulative' AS played,payload->>'player_is_paused' AS paused FROM data_events WHERE tenant_id=$1 ORDER BY sequence DESC LIMIT 12",
          [tenant],
        )
      ).rows,
    );
    throw error;
  } finally {
    release();
    await page.goto("about:blank");
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
  }
});
