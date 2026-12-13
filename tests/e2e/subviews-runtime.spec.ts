import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { choose } from "./fixtures/player-controls.js";

// Actual decoded media and native fullscreen. Quality requests are exercised
// while old frames remain buffered; no playhead, clock or counter is fabricated.
test("decoded quality stays with buffered frames until active playback changes, with native modes and durable counter intervals", async ({
  page,
}) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(10000);
  const tenant = randomUUID(),
    key = "subviews-decoded-" + randomUUID(),
    dir = await mkdtemp(join(tmpdir(), "subviews-decoded-"));
  let allowHigh = false,
    release!: () => void,
    proof: Record<string, unknown> | undefined;
  const gate = new Promise<void>((r) => (release = r)),
    external: string[] = [],
    errors: string[] = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://local").pathname.slice(1);
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (
      !/^(master\.m3u8|(?:low|high)\/(?:index\.m3u8|init\.mp4|segment-\d+\.m4s))$/.test(
        path,
      )
    ) {
      res.statusCode = 404;
      return res.end();
    }
    if (/^high\/segment-/.test(path) && !allowHigh) await gate;
    try {
      res.setHeader(
        "Content-Type",
        path.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4",
      );
      res.end(await readFile(join(dir, path)));
    } catch {
      res.statusCode = 404;
      res.end();
    }
  });
  try {
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data subviews browser fixture')",
      [tenant],
    );
    await pool.query(
      "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Decoded subviews')",
      [randomUUID(), tenant, key],
    );
    const { mkdir } = await import("node:fs/promises");
    for (const [name, size, fps, bitrate] of [
      ["low", "320x180", 24, "250k"],
      ["high", "640x360", 30, "900k"],
    ] as const) {
      const target = join(dir, name);
      await mkdir(target);
      await runMediaProcess(config.ffmpeg, [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=${size}:rate=${fps}`,
        "-t",
        "24",
        "-an",
        "-c:v",
        "libx264",
        "-profile:v",
        "baseline",
        "-level:v",
        "3.0",
        "-preset",
        "ultrafast",
        "-threads",
        "1",
        "-b:v",
        bitrate,
        "-g",
        String(fps * 2),
        "-sc_threshold",
        "0",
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
        join(target, "segment-%d.m4s"),
        join(target, "index.m3u8"),
      ]);
    }
    await writeFile(
      join(dir, "master.m3u8"),
      '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,FRAME-RATE=24.000,CODECS="avc1.42c01e",NAME="low"\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360,FRAME-RATE=30.000,CODECS="avc1.42c01e",NAME="high"\nhigh/index.m3u8\n',
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => {
      if (r.method() === "POST" && new URL(r.url()).port !== "4321")
        external.push(new URL(r.url()).origin);
    });
    await page.goto(
      "/@fs" + process.cwd() + "/tests/e2e/fixtures/player-react.html?strict",
    );
    await page.waitForFunction(() => Boolean(window.playerHarness));
    const descriptor = {
      url: `http://127.0.0.1:${port}/master.m3u8?token=never-retain-quality-token`,
      playbackId: "subview-decoded",
      analytics: {
        collectionKey: key,
        collectionDomain: "localhost:4321",
        videoId: "decoded-subviews",
      },
    };
    await page.evaluate(
      (d) => window.playerHarness.setDescriptor(d),
      descriptor,
    );
    const video = page.getByLabel("Video player", { exact: true });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(3);
    await choose(page, "Quality", "180p");
    await page.evaluate(() => {
      const v = window.playerHarness.mediaNode!,
        frames: { time: number; width: number; height: number }[] = [];
      (window as any).subviewFrames = frames;
      const sample = (_now: number, metadata: VideoFrameCallbackMetadata) => {
        frames.push({
          time: Date.now(),
          width: metadata.width,
          height: metadata.height,
        });
        if (frames.length < 3000) v.requestVideoFrameCallback(sample);
      };
      v.requestVideoFrameCallback(sample);
    });
    await video.evaluate(async (v: HTMLVideoElement) => {
      v.muted = true;
      await v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoHeight))
      .toBe(180);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(0.5);
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    const events = async () =>
      (
        await pool.query(
          "SELECT payload FROM data_events WHERE tenant_id=$1 ORDER BY view_id,sequence",
          [tenant],
        )
      ).rows.map((r) => r.payload);
    await expect
      .poll(async () => (await events()).some((e) => e.event === "pause"), {
        timeout: 15000,
      })
      .toBe(true);
    // RED for the missing adapter fields, while allowing the actual switch and
    // fullscreen checks below to exercise their independent missing boundaries.
    expect
      .soft(
        (await events()).some(
          (e) =>
            e.video_source_fps === 24 &&
            e.video_source_codec === "avc1.42c01e" &&
            e.video_source_rendition_name === "low",
        ),
      )
      .toBe(true);
    const requestedAt = Date.now();
    await choose(page, "Quality", "360p");
    expect(await video.evaluate((v: HTMLVideoElement) => v.videoHeight)).toBe(
      180,
    );
    await video.evaluate(async (v: HTMLVideoElement) => {
      await v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(0.9);
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    await expect
      .poll(
        async () => (await events()).filter((e) => e.event === "pause").length,
        { timeout: 15000 },
      )
      .toBeGreaterThanOrEqual(2);
    expect(
      (await events()).filter(
        (e) =>
          e.event === "renditionchange" &&
          e.viewer_time >= requestedAt &&
          e.video_source_height === 360,
      ),
    ).toEqual([]);
    allowHigh = true;
    release();
    await video.evaluate(async (v: HTMLVideoElement) => {
      await v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoHeight), {
        timeout: 20000,
      })
      .toBe(360);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(2.5);
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    await expect
      .poll(
        async () =>
          (await events()).some(
            (e) =>
              e.event === "renditionchange" && e.video_source_height === 360,
          ),
        { timeout: 15000 },
      )
      .toBe(true);
    await expect
      .poll(
        async () =>
          (await events()).some(
            (e) =>
              e.event === "renditionchange" &&
              e.video_source_height === 360 &&
              e.video_source_fps === 30,
          ),
        { timeout: 15000 },
      )
      .toBe(true);
    const firstHighEvent = (await events()).find(
      (e) => e.event === "renditionchange" && e.video_source_height === 360,
    );
    const high = (await events()).find(
      (e) =>
        e.event === "renditionchange" &&
        e.video_source_height === 360 &&
        e.video_source_fps === 30,
    );
    expect(high).toMatchObject({
      video_source_width: 640,
      video_source_height: 360,
      video_source_fps: 30,
      video_source_codec: "avc1.42c01e",
      video_source_rendition_name: "high",
    });
    expect(high.video_source_bitrate).toBeGreaterThan(0);
    const frames = await page.evaluate(
      () =>
        (window as any).subviewFrames as {
          time: number;
          width: number;
          height: number;
        }[],
    );
    expect(frames.some((f) => f.height === 180 && f.time >= requestedAt)).toBe(
      true,
    );
    expect(frames.some((f) => f.height === 360)).toBe(true);
    const firstHigh = frames.find((f) => f.height === 360)!;
    expect(Math.abs(firstHighEvent.viewer_time - firstHigh.time)).toBeLessThan(
      750,
    );
    expect(high.viewer_time - firstHighEvent.viewer_time).toBeLessThan(750);
    await page.evaluate(() => {
      const other = document.createElement("video");
      other.id = "other-subview-video";
      document.body.append(other);
      for (const [id, target] of [
        ["own-fullscreen", window.playerHarness.mediaNode!],
        ["other-fullscreen", other],
      ] as const) {
        const button = document.createElement("button");
        button.id = id;
        button.textContent = id;
        button.onclick = () => {
          void target.requestFullscreen();
        };
        document.body.append(button);
      }
    });
    await page.locator("#other-fullscreen").click();
    await expect
      .poll(() => page.evaluate(() => document.fullscreenElement?.id))
      .toBe("other-subview-video");
    await page.evaluate(() => document.exitFullscreen());
    await page.locator("#own-fullscreen").click();
    await expect
      .poll(() =>
        video.evaluate((v) => v.ownerDocument.fullscreenElement === v),
      )
      .toBe(true);
    await video.evaluate(async (v: HTMLVideoElement) => {
      await v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(3.2);
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    await page.evaluate(() => document.exitFullscreen());
    await expect
      .poll(() => page.evaluate(() => document.fullscreenElement === null))
      .toBe(true);
    // The pinned core emits its initial standard mode automatically. Native
    // exitFullscreen resolves before the fullscreenchange event task is delivered.
    await expect
      .poll(
        async () =>
          (await events()).filter(
            (e) =>
              e.event === "playbackmodechange" &&
              e.player_playback_mode === "standard",
          ).length,
        { timeout: 15000 },
      )
      .toBe(2);
    const pipAvailable = await page.evaluate(
      () => document.pictureInPictureEnabled,
    );
    let pip: { observed: boolean; reason?: string } = {
      observed: false,
      reason: "Native API unavailable",
    };
    if (pipAvailable) {
      await page.evaluate(() => {
        const button = document.createElement("button");
        button.id = "native-subview-pip";
        button.textContent = "Native PiP";
        button.onclick = async () => {
          try {
            await window.playerHarness.mediaNode!.requestPictureInPicture();
            (window as any).subviewNativePip = {
              observed:
                document.pictureInPictureElement ===
                window.playerHarness.mediaNode,
            };
          } catch (e) {
            (window as any).subviewNativePip = {
              observed: false,
              reason: (e as Error).name,
            };
          }
        };
        document.body.append(button);
      });
      await page.locator("#native-subview-pip").click();
      await page.waitForFunction(() =>
        Boolean((window as any).subviewNativePip),
      );
      pip = await page.evaluate(() => (window as any).subviewNativePip);
      if (pip.observed) {
        const at = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
        await video.evaluate(async (v: HTMLVideoElement) => {
          await v.play();
        });
        await expect
          .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
          .toBeGreaterThan(at + 0.3);
        await video.evaluate((v: HTMLVideoElement) => v.pause());
        await page.evaluate(() => document.exitPictureInPicture());
        await expect
          .poll(() =>
            page.evaluate(() => document.pictureInPictureElement === null),
          )
          .toBe(true);
        await expect
          .poll(
            async () =>
              (await events()).filter(
                (e) =>
                  e.event === "playbackmodechange" &&
                  e.player_playback_mode === "standard",
              ).length,
            { timeout: 15000 },
          )
          .toBe(3);
      }
    }
    const closeAt = await video.evaluate(
      (v: HTMLVideoElement) => v.currentTime,
    );
    await video.evaluate(async (v: HTMLVideoElement) => {
      await v.play();
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(closeAt + 0.2);
    await page.evaluate(() => window.playerHarness.setMounted(false));
    await expect
      .poll(async () => (await events()).some((e) => e.event === "viewend"), {
        timeout: 15000,
      })
      .toBe(true);
    const all = await events(),
      modes = all
        .filter((e) => e.event === "playbackmodechange")
        .map((e) => e.player_playback_mode);
    expect(modes).toEqual([
      "standard",
      "fullscreen",
      "standard",
      ...(pip.observed ? ["pip", "standard"] : []),
    ]);
    const views = (
      await pool.query(
        "SELECT id,subviews FROM data_views WHERE tenant_id=$1",
        [tenant],
      )
    ).rows;
    expect(views).toHaveLength(1);
    const summary = views[0].subviews;
    expect(summary.status).toBe("ready");
    expect(summary.playingTimeMs).toBeGreaterThan(500);
    expect(summary.playingTimeMs).toBeLessThan(6000);
    const totals = (
      await pool.query(
        "SELECT subview_type,sum(playing_ms)::double precision AS ms FROM data_subviews WHERE view_id=$1 GROUP BY subview_type",
        [views[0].id],
      )
    ).rows;
    expect(totals).toHaveLength(2);
    for (const total of totals)
      expect(total.ms).toBeCloseTo(summary.placedPlayingTimeMs, 6);
    const quality = (
      await pool.query(
        "SELECT attrs,sum(playing_ms)::double precision AS ms FROM data_subviews WHERE view_id=$1 AND subview_type='rendition' GROUP BY attrs",
        [views[0].id],
      )
    ).rows;
    expect(
      quality.some((r) => r.attrs.video_source_height === 180 && r.ms > 100),
    ).toBe(true);
    expect(
      quality.some((r) => r.attrs.video_source_height === 360 && r.ms > 100),
    ).toBe(true);
    expect(JSON.stringify(all)).not.toContain("never-retain-quality-token");
    expect(external).toEqual([]);
    expect(errors).toEqual([]);
    const sources = Object.fromEntries(
      await Promise.all(
        [
          "packages/player/src/analytics.ts",
          "packages/player/src/VideoPlayer.tsx",
          "tests/e2e/subviews-runtime.spec.ts",
        ].map(async (path) => [
          path,
          createHash("sha256")
            .update(await readFile(path))
            .digest("hex"),
        ]),
      ),
    );
    proof = {
      recorded_at: new Date().toISOString(),
      authority:
        "Actual generated FFmpeg HLS decoded in Chromium with requestVideoFrameCallback, real pinned mux-embed packets and owned HTTP/PostgreSQL. Synthetic listener fixture is a separate test, not native/decoded proof.",
      browser: page.context().browser()?.version(),
      qualities: [
        { height: 180, fps: 24, name: "low" },
        { height: 360, fps: 30, name: "high" },
      ],
      requested_while_old_frames_buffered: true,
      no_premature_high_boundary: true,
      decoded_frames: frames.length,
      physical_boundary_to_first_high_frame_ms:
        firstHighEvent.viewer_time - firstHigh.time,
      confirmed_metadata_delay_ms:
        high.viewer_time - firstHighEvent.viewer_time,
      native_fullscreen_observed: true,
      other_video_fullscreen_ignored: true,
      native_pip: pip,
      logical_views: views.length,
      unmounted_while_playing: true,
      summary,
      interval_totals: totals,
      quality_totals: quality,
      mode_events: modes,
      external_posts: external.length,
      page_errors: errors,
      sources,
    };
  } finally {
    allowHigh = true;
    release();
    await page.goto("about:blank");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
  }
  expect(
    (
      await pool.query("SELECT count(*)::int AS n FROM tenants WHERE id=$1", [
        tenant,
      ])
    ).rows[0].n,
  ).toBe(0);
  await writeFile(
    test.info().outputPath("data-subviews-decoded-runtime.json"),
    JSON.stringify({ ...proof, owned_fixture_deleted: true }, null, 2) + "\n",
  );
});

test("synthetic listener ownership rejects other-player PiP and stale adapters and cleans up across reconnect and destroy", async ({
  page,
}) => {
  const tenant = randomUUID(),
    key = "subviews-listeners-" + randomUUID();
  try {
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data subviews browser fixture')",
      [tenant],
    );
    await pool.query(
      "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Synthetic ownership')",
      [randomUUID(), tenant, key],
    );
    await page.goto(
      "/@fs" + process.cwd() + "/tests/e2e/fixtures/subview-analytics.html",
    );
    await page.waitForFunction(() => Boolean((window as any).subviewHarness));
    await page.evaluate(
      (options) => (window as any).subviewHarness.configure(options),
      {
        collectionKey: key,
        collectionDomain: "localhost:4321",
        videoId: "synthetic-ownership",
      },
    );
    const events = async () =>
      (
        await pool.query(
          "SELECT payload FROM data_events WHERE tenant_id=$1 ORDER BY view_id,sequence",
          [tenant],
        )
      ).rows.map((r) => r.payload);
    await expect
      .poll(
        async () => (await events()).some((e) => e.video_source_fps === 24),
        { timeout: 15000 },
      )
      .toBe(true);
    await page.evaluate(() => (window as any).subviewHarness.begin());
    await page.evaluate(() => {
      const h = (window as any).subviewHarness;
      h.mode("other", "other");
      h.mode("other", "own");
      h.mode("none", "own");
      h.mode("own", "own");
      h.mode("own", "own");
      h.mode("none", "own");
    });
    await page.evaluate(() => (window as any).subviewHarness.replaceAdapter());
    // Let the real replacement subscription establish its baseline, then change
    // only the stale adapter. Cached state must not consume that silent change.
    await page.evaluate(() => new Promise<void>((r) => queueMicrotask(r)));
    await page.evaluate(() =>
      (window as any).subviewHarness.quality(
        {
          width: 640,
          height: 360,
          bitrate: 900000,
          frameRate: 60,
          codec: "avc1.stale",
        },
        "stale",
      ),
    );
    await page.evaluate(() =>
      (window as any).subviewHarness.mode("own", "own"),
    );
    await page.evaluate(() => (window as any).subviewHarness.mount(false));
    await expect
      .poll(async () => (await events()).some((e) => e.event === "viewend"), {
        timeout: 15000,
      })
      .toBe(true);
    const first = await events();
    expect(first.some((e) => e.video_source_codec === "avc1.stale")).toBe(
      false,
    );
    expect(
      first
        .filter((e) => e.event === "playbackmodechange")
        .map((e) => e.player_playback_mode),
    ).toEqual(["standard", "pip", "standard", "pip"]);
    expect(first.every((e) => e.video_source_rendition_name == null)).toBe(
      true,
    );
    const before = first.length;
    await page.evaluate(() => (window as any).subviewHarness.disposeMode());
    await page.evaluate(() => (window as any).subviewHarness.mount(true));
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
    await page.evaluate(() => (window as any).subviewHarness.begin());
    await page.evaluate(() => (window as any).subviewHarness.renewMedia());
    await page.evaluate(() => new Promise<void>((r) => queueMicrotask(r)));
    await page.evaluate(() => {
      const h = (window as any).subviewHarness;
      h.quality(
        {
          width: 320,
          height: 180,
          bitrate: 300000,
          frameRate: 24,
          codec: "avc1.reconnected",
        },
        "current",
      );
      h.mode("own", "own");
      h.mode("none", "own");
    });
    await page.evaluate(() => (window as any).subviewHarness.mount(false));
    await expect
      .poll(
        async () =>
          (await events()).filter((e) => e.event === "viewend").length,
        { timeout: 15000 },
      )
      .toBe(2);
    const all = await events();
    expect(all.length).toBeGreaterThan(before);
    expect(all.some((e) => e.video_source_codec === "avc1.reconnected")).toBe(
      true,
    );
    const records = (
      await pool.query(
        "SELECT sdk_view_id,projection,event_count FROM data_views WHERE tenant_id=$1 ORDER BY created_at",
        [tenant],
      )
    ).rows;
    if (records.length !== 2)
      await writeFile(
        test.info().outputPath("synthetic-view-diagnostic.json"),
        JSON.stringify(
          {
            records,
            events: all.map((e) => ({
              view: e.view_id,
              sequence: e.view_sequence_number,
              event: e.event,
              paused: e.player_is_paused,
              fps: e.video_source_fps,
              mode: e.player_playback_mode,
            })),
          },
          null,
          2,
        ),
      );
    expect(records).toHaveLength(2);
  } finally {
    await page.goto("about:blank");
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  }
});
