import { test, expect, type Locator } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest } from "node:http";
import type { JobWithMetadata } from "pg-boss";
import {
  Orilla,
  uploadFile,
  signPlaybackToken,
  type CreatedSigningKey,
} from "../../packages/sdk/dist/index.js";
import { pool, transaction } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { insertTextTracks } from "../../packages/core/assets/tracks.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import {
  processTrack,
  type TrackJob,
} from "../../apps/worker/src/jobs/tracks.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { createSourceDownloader } from "../../packages/media/processing/ingest.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";
import { choose, selected } from "./fixtures/player-controls.js";

const tenant = randomUUID(),
  access = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  assets: string[] = [];
const sdk = new Orilla({
  baseURL: config.publicUrl,
  tokenId: access,
  tokenSecret: secret,
});
let dir: string,
  alternate: Buffer,
  port: number,
  key: CreatedSigningKey,
  rule: string,
  videoId: string,
  audioId: string,
  clipId: string;
const server = createServer((req, res) => {
  if (req.url?.startsWith("/watch")) {
    res.setHeader("Content-Type", "text/html");
    res.end("<!doctype html><title>Audio fixture</title><main></main>");
  } else if (req.url?.startsWith("/captions"))
    res.end("WEBVTT\n\n00:00:00.000 --> 00:00:19.000\nAudio fixture caption\n");
  else res.end(alternate);
});
const downloader = createSourceDownloader({
  resolve: async () => [{ address: "93.184.216.34", family: 4 }],
  open: (url, options, cb) =>
    httpRequest(
      new URL(url.pathname, `http://127.0.0.1:${port}`),
      { ...options, lookup: undefined },
      cb,
    ),
});
async function prepare(file: string) {
  const upload = await sdk.uploads.create({
    cors_origin: config.webOrigin,
    new_asset_settings: {
      playback_policies: ["public"],
      inputs: [{ language_code: "en", name: "English" }],
    },
  });
  await uploadFile(upload.url!, await readFile(file));
  const id = (await sdk.uploads.retrieve(upload.id)).asset_id!;
  assets.push(id);
  await expect
    .poll(async () => (await sdk.assets.retrieve(id)).status, {
      timeout: 90000,
    })
    .toBe("ready");
  // Fixture transport serves deterministic audio; the real processor writes/authorizes all media.
  // Mark its outbox sent in the same transaction so the background worker cannot race this controlled download.
  const trackIds = await transaction(async (db) => {
    await db.query(
      "SELECT id FROM assets WHERE id=$1 AND status='ready' FOR UPDATE",
      [id],
    );
    const ids = await insertTextTracks(db, id, [
      {
        type: "audio",
        url: "https://audio.example/voice.wav",
        language_code: "es",
        name: "Español",
      },
      {
        type: "audio",
        url: "https://audio.example/voice.wav",
        language_code: "es",
        name: "Comentario",
      },
      {
        type: "text",
        text_type: "subtitles",
        url: "https://audio.example/captions.vtt",
        language_code: "es",
        name: "Test",
      },
    ]);
    await db.query(
      "UPDATE track_outbox SET sent_at=now() WHERE track_id=ANY($1::uuid[])",
      [ids],
    );
    return ids;
  });
  for (const trackId of trackIds)
    await processTrack(
      {
        data: { trackId, generation: 1 },
        retryCount: 0,
        retryLimit: 2,
      } as JobWithMetadata<TrackJob>,
      downloader,
    );
  return (await sdk.assets.createPlaybackId(id, "signed")).id;
}
test.beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Alternate audio browser",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      access,
      hashSecret(secret),
      tenant,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  dir = await mkdtemp(join(tmpdir(), "alternate-audio-browser-"));
  const video = join(dir, "video.mp4"),
    primary = join(dir, "primary.wav"),
    alt = join(dir, "alternate.wav");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=24",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "20",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-threads",
    "1",
    "-c:a",
    "aac",
    video,
  ]);
  for (const [file, frequency] of [
    [primary, 440],
    [alt, 880],
  ] as const)
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${frequency}:sample_rate=48000`,
      "-t",
      "20",
      "-c:a",
      "pcm_s16le",
      file,
    ]);
  alternate = await readFile(alt);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  key = await sdk.signingKeys.create();
  rule = (
    await sdk.playbackRestrictions.create({
      referrer: { allowed_domains: ["localhost"] },
    })
  ).id;
  videoId = await prepare(video);
  audioId = await prepare(primary);
  const parent = (await sdk.playbackId(videoId)).object.id;
  const clip = await sdk.assets.create({
    inputs: [{ url: `mux://assets/${parent}`, start_time: 5, end_time: 10 }],
    playback_policies: ["public"],
  });
  assets.push(clip.id);
  await expect
    .poll(
      async () => {
        const current = await sdk.assets.retrieve(clip.id);
        return (
          current.status === "ready" &&
          current.tracks?.some(
            (t) => t.type === "audio" && !t.primary && t.status === "ready",
          )
        );
      },
      { timeout: 90000 },
    )
    .toBe(true);
  clipId = (await sdk.assets.createPlaybackId(clip.id, "signed")).id;
});
test.afterAll(async () => {
  for (const id of assets) {
    await sdk.assets.delete(id);
    await expect
      .poll(
        async () =>
          (await pool.query("SELECT status FROM assets WHERE id=$1", [id]))
            .rows[0]?.status,
        { timeout: 60000 },
      )
      .toBe("deleted");
    await deletePrefix(`assets/${id}/`);
    for (const table of ["job_outbox", "asset_events"])
      await pool.query(`DELETE FROM ${table} WHERE asset_id=$1`, [id]);
    await pool.query("DELETE FROM assets WHERE id=$1", [id]);
  }
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (dir) await rm(dir, { recursive: true, force: true });
});
const token = (id: string, expiresIn = 300, limitQuality = true) =>
  signPlaybackToken(id, key, {
    expiresIn,
    playbackRestrictionId: rule,
    playbackModifiers: limitQuality ? { maxResolution: "360p" } : undefined,
  });
async function frequency(video: Locator) {
  return video.evaluate(async (v: HTMLVideoElement) => {
    const runtime = window as unknown as {
      audioProbe?: {
        video: HTMLVideoElement;
        context: AudioContext;
        analyser: AnalyserNode;
      };
    };
    if (runtime.audioProbe?.video !== v) {
      await runtime.audioProbe?.context.close();
      const context = new AudioContext(),
        analyser = context.createAnalyser(),
        gain = context.createGain();
      analyser.fftSize = 8192;
      gain.gain.value = 0;
      context.createMediaElementSource(v).connect(analyser);
      analyser.connect(gain);
      gain.connect(context.destination);
      runtime.audioProbe = { video: v, context, analyser };
    }
    const { context, analyser } = runtime.audioProbe!;
    await context.resume();
    v.muted = false;
    v.volume = 1;
    v.loop = true;
    await v.play();
    const bins = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(bins);
    let index = 1;
    for (let i = 2; i < bins.length; i++) if (bins[i] > bins[index]) index = i;
    return bins[index] > -80
      ? (index * context.sampleRate) / analyser.fftSize
      : 0;
  });
}
async function expectFrequency(video: Locator, want: number) {
  await expect
    .poll(async () => Math.abs((await frequency(video)) - want), {
      timeout: 20000,
    })
    .toBeLessThan(15);
}

test("audio language and captions survive changed signed credentials in the React player", async ({
  page,
  request,
}) => {
  page.setDefaultTimeout(15000);
  const first = await token(videoId, 300, false),
    descriptor = async (t: string) => {
      const response = await request.get(
        `${config.publicUrl}/playback/${videoId}?playback-token=${t}`,
        { headers: { referer: "http://localhost:5178/" } },
      );
      expect(response.status()).toBe(200);
      return response.json();
    };
  await page.goto(
    "http://localhost:5178/@fs" +
      process.cwd() +
      "/tests/e2e/fixtures/player-react.html",
  );
  await page.waitForFunction(() => Boolean(window.playerHarness));
  const initial = await descriptor(first);
  await page.evaluate((d) => window.playerHarness.setDescriptor(d), initial);
  let video = page.locator("video");
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), {
      timeout: 30000,
    })
    .toBeGreaterThanOrEqual(2);
  await page.locator(".orilla-skin").click({ position: { x: 10, y: 10 } });
  await expectFrequency(video, 440);
  await choose(page, "Audio", "Español");
  await expectFrequency(video, 880);
  await choose(page, "Captions", "Test");
  await expect
    .poll(() =>
      video.evaluate((v: HTMLVideoElement) =>
        Array.from(v.textTracks).some((t) =>
          Array.from(t.cues ?? []).some(
            (c) => (c as VTTCue).text === "Audio fixture caption",
          ),
        ),
      ),
    )
    .toBe(true);
  const assetId = (await sdk.playbackId(videoId)).object.id,
    selectedTrack = (await sdk.assets.retrieve(assetId)).tracks!.find(
      (t) => t.type === "audio" && t.name === "Español",
    )!;
  await choose(page, "Quality", "360p");
  await video.evaluate((v: HTMLVideoElement) => {
    v.pause();
    v.currentTime = 8;
  });
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeCloseTo(8, 1);
  await sdk.assets.updateTrack(assetId, selectedTrack.id, {
    name: "Español latino",
  });
  const sameURL = { ...(await descriptor(first)), url: initial.url };
  await page.evaluate((d) => window.playerHarness.setDescriptor(d), sameURL);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(2);
  await selected(page, "Audio", "Español latino");
  await selected(page, "Captions", "Test");
  await selected(page, "Quality", "360p");
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeCloseTo(8, 1);
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  const next = await token(videoId, 600, false);
  expect(next === first).toBe(false);
  await page.evaluate(
    (d) => window.playerHarness.setDescriptor(d),
    await descriptor(next),
  );
  video = page.locator("video");
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), {
      timeout: 30000,
    })
    .toBeGreaterThanOrEqual(2);
  await selected(page, "Audio", "Español latino");
  await selected(page, "Captions", "Test");
  await page.locator(".orilla-skin").click({ position: { x: 10, y: 10 } });
  await expectFrequency(video, 880);
  await sdk.assets.updateTrack(assetId, selectedTrack.id, { name: "Español" });
});
test("restricted video, audio-only and clipped iframes switch real decoded audio using delegated child URLs", async ({
  page,
}) => {
  const responses: Array<{ path: string; status: number; context: boolean }> =
    [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname.includes("/audio/"))
      responses.push({
        path: url.pathname,
        status: response.status(),
        context: url.searchParams.has("embed-context"),
      });
  });
  for (const id of [videoId, audioId, clipId]) {
    const embed = new URL(sdk.media.embedURL(id, await token(id)));
    embed.searchParams.set("autoplay", "true");
    embed.searchParams.set("muted", "true");
    await page.goto(`http://localhost:${port}/watch`);
    await page.evaluate((url) => {
      const frame = document.createElement("iframe");
      frame.id = "audio-player";
      frame.title = "Audio languages";
      frame.allow = "autoplay; fullscreen";
      frame.src = url;
      frame.style.width = "640px";
      frame.style.height = "360px";
      document.querySelector("main")!.append(frame);
    }, embed.toString());
    const root = page.frameLocator("#audio-player"),
      video = root.locator("video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), {
        timeout: 30000,
      })
      .toBeGreaterThan(0.1);
    await root.locator(".orilla-skin").click({ position: { x: 10, y: 10 } });
    await expectFrequency(video, 440);
    await choose(root, "Audio", "Español");
    await expectFrequency(video, 880);
    await choose(root, "Audio", "English");
    await expectFrequency(video, 440);
    await choose(root, "Audio", "Español");
    await expectFrequency(video, 880);
    expect(
      responses.some(
        (r) =>
          r.path.startsWith(`/stream/${id}/audio/`) &&
          r.path.endsWith(".m4s") &&
          r.status === 200 &&
          r.context,
      ),
    ).toBe(true);
  }
  await writeFile(
    ".local/alternate-audio-browser-responses.json",
    JSON.stringify(responses, null, 2),
  );
});
