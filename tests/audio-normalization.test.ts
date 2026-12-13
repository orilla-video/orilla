import { afterAll, beforeAll, it, expect } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { config } from "../packages/core/infrastructure/config.js";
import {
  encodeVideo,
  runMediaProcess,
} from "../packages/media/processing/encode.js";
import { encodeStatic } from "../packages/media/processing/static.js";
import { encodeMaster } from "../packages/media/processing/master.js";
const exec = promisify(execFile);
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "audio-normalization-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
async function fixture(name: string, channels = 2, amplitude = 0.005) {
  const path = join(dir, name + ".mkv"),
    layout = channels === 6 ? "5.1" : channels === 1 ? "mono" : "stereo";
  const expressions = Array.from(
    { length: channels },
    (_, i) => `${amplitude}*sin(2*PI*${i === 3 ? 80 : 440 + i * 110}*t)`,
  ).join("|");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x90:rate=24",
    ...(channels
      ? ["-f", "lavfi", "-i", `aevalsrc=${expressions}:s=48000:c=${layout}`]
      : []),
    "-t",
    "8",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "1",
    ...(channels ? ["-c:a", "pcm_s16le"] : ["-an"]),
    path,
  ]);
  return path;
}
// Independent decoded-output measurement: no production normalization helpers.
async function measure(path: string) {
  const { stdout } = await exec(
    config.ffmpeg,
    [
      "-v",
      "error",
      "-nostdin",
      "-protocol_whitelist",
      "file,crypto,data",
      "-i",
      path,
      "-map",
      "0:a:0",
      "-vn",
      "-af",
      "loudnorm=I=-24:TP=-2:LRA=11:print_format=json:stats_file=-",
      "-f",
      "null",
      "-",
    ],
    { timeout: 60000, maxBuffer: 1024 * 1024 },
  );
  const stats = JSON.parse(stdout),
    numeric = (value: string) => (value === "-inf" ? -Infinity : Number(value));
  return { integrated: numeric(stats.input_i), peak: numeric(stats.input_tp) };
}
async function probe(path: string) {
  return JSON.parse(
    (
      await exec(
        config.ffprobe,
        [
          "-v",
          "error",
          "-protocol_whitelist",
          "file,crypto,data",
          "-show_streams",
          "-show_format",
          "-of",
          "json",
          path,
        ],
        { timeout: 30000 },
      )
    ).stdout,
  );
}
const digest = async (path: string) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
async function normalized(path: string, channels: number) {
  const loud = await measure(path);
  expect(loud.integrated).toBeGreaterThanOrEqual(-25);
  expect(loud.integrated).toBeLessThanOrEqual(-23);
  expect(loud.peak).toBeLessThanOrEqual(-1);
  const p = await probe(path),
    audio = p.streams.find(
      (s: { codec_type: string }) => s.codec_type === "audio",
    );
  expect(audio.channels).toBe(channels);
  expect(Math.abs(Number(p.format.duration) - 8)).toBeLessThan(0.1);
  const video = p.streams.find(
    (s: { codec_type: string }) => s.codec_type === "video",
  );
  if (
    video &&
    Number.isFinite(Number(video.duration)) &&
    Number.isFinite(Number(audio.duration))
  )
    expect(
      Math.abs(Number(video.duration) - Number(audio.duration)),
    ).toBeLessThan(0.1);
}
it("normalizes quiet stereo across HLS, MP4, M4A and master while retaining source bytes", async () => {
  const input = await fixture("quiet"),
    before = await digest(input);
  expect((await measure(input)).integrated).toBeLessThan(-40);
  const hls = await encodeVideo(input, join(dir, "quiet-hls"), {
    normalizeAudio: true,
  });
  await normalized(join(hls.directory, hls.variants[0].name, "index.m3u8"), 2);
  const mp4 = join(dir, "quiet.mp4"),
    m4a = join(dir, "quiet.m4a"),
    master = join(dir, "quiet-master.mp4");
  await encodeStatic(input, mp4, "highest", hls.variants, undefined, true);
  await normalized(mp4, 2);
  await encodeStatic(input, m4a, "audio-only", hls.variants, undefined, true);
  await normalized(m4a, 2);
  await encodeMaster(input, master, hls.variants, undefined, true);
  await normalized(master, 2);
  expect(await digest(input)).toBe(before);
}, 120000);
it("keeps normalization off by default and preserves mono and 5.1 channels", async () => {
  for (const channels of [1, 6]) {
    const input = await fixture("default-" + channels, channels),
      source = await measure(input),
      hls = await encodeVideo(input, join(dir, "default-" + channels));
    const output = join(hls.directory, hls.variants[0].name, "index.m3u8");
    const result = await measure(output);
    expect(Math.abs(result.integrated - source.integrated)).toBeLessThan(1);
    expect(
      (await probe(output)).streams.find(
        (s: { codec_type: string }) => s.codec_type === "audio",
      ).channels,
    ).toBe(channels);
  }
}, 120000);
it("normalizes loud multichannel audio without downmixing and silent/video-only sources remain valid", async () => {
  for (const channels of [1, 6]) {
    const input = await fixture("loud-" + channels, channels, 0.2),
      hls = await encodeVideo(input, join(dir, "loud-hls-" + channels), {
        normalizeAudio: true,
      });
    await normalized(
      join(hls.directory, hls.variants[0].name, "index.m3u8"),
      channels,
    );
    const mp4 = join(dir, "loud-" + channels + ".mp4");
    await encodeStatic(input, mp4, "highest", hls.variants, undefined, true);
    await normalized(mp4, channels);
  }
  const silence = await encodeVideo(
    await fixture("silence", 2, 0),
    join(dir, "silence-hls"),
    { normalizeAudio: true },
  );
  expect(
    (
      await measure(
        join(silence.directory, silence.variants[0].name, "index.m3u8"),
      )
    ).integrated,
  ).toBe(-Infinity);
  const video = await encodeVideo(
    await fixture("video-only", 0),
    join(dir, "video-only-hls"),
    { normalizeAudio: true },
  );
  expect(
    (
      await probe(join(video.directory, video.variants[0].name, "index.m3u8"))
    ).streams.some((s: { codec_type: string }) => s.codec_type === "audio"),
  ).toBe(false);
}, 120000);
it("rejects an aborted normalization request before producing media", async () => {
  const input = await fixture("abort"),
    controller = new AbortController();
  controller.abort();
  await expect(
    encodeVideo(input, join(dir, "aborted"), {
      normalizeAudio: true,
      signal: controller.signal,
    }),
  ).rejects.toThrow();
});
