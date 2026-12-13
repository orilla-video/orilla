import { beforeAll, afterAll, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runMediaProcess,
  probeSource,
} from "../packages/media/processing/encode.js";
import { config } from "../packages/core/infrastructure/config.js";
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "orilla-test-mode-media-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
// Catches silently flagging a test asset without limiting its real media or burning a mark.
for (const video of [true, false])
  it(`limits actual ${video ? "video pixels and audio" : "audio-only"} while preserving the original input`, async () => {
    const input = join(dir, video ? "long.mp4" : "long.wav"),
      output = join(dir, video ? "limited.mp4" : "limited.m4a");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      ...(video ? ["-f", "lavfi", "-i", "color=c=blue:s=160x90:r=10"] : []),
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "12",
      ...(video
        ? ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"]
        : []),
      input,
    ]);
    const { prepareTestSource } = await import(
      "../packages/media/processing/test-source.js"
    );
    const result = await prepareTestSource(input, output),
      original = await probeSource(input),
      limited = await probeSource(output);
    expect(result.sourceDuration).toBeCloseTo(12, 1);
    expect(original.duration).toBeCloseTo(12, 1);
    expect(limited.duration).toBeGreaterThan(9.8);
    expect(limited.duration).toBeLessThanOrEqual(10.05);
    expect(limited.hasVideo).toBe(video);
    expect(limited.audioChannels).toBe(1);
    if (video) {
      expect([limited.width, limited.height]).toEqual([160, 90]);
      const pixels = await runMediaProcess(config.ffmpeg, [
        "-v",
        "error",
        "-i",
        output,
        "-vf",
        "crop=120:20:0:0,signalstats,metadata=print:file=-",
        "-frames:v",
        "1",
        "-f",
        "null",
        "-",
      ]);
      expect(
        Number(/lavfi.signalstats.YMAX=(\d+)/.exec(pixels)?.[1]),
      ).toBeGreaterThan(200);
    }
  });
it("keeps a short portrait input short, preserving portrait geometry", async () => {
  const input = join(dir, "short.mp4"),
    output = join(dir, "portrait.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=90x160:r=10",
    "-t",
    "0.6",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    input,
  ]);
  const { prepareTestSource } = await import(
    "../packages/media/processing/test-source.js"
  );
  await prepareTestSource(input, output);
  const actual = await probeSource(output);
  expect(actual.duration).toBeCloseTo(0.6, 1);
  expect([actual.width, actual.height]).toEqual([90, 160]);
});
it("caps sparse video packet tails as well as frame start timestamps", async () => {
  const input = join(dir, "sparse.mp4"),
    output = join(dir, "sparse-test.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=160x90:r=1/3",
    "-t",
    "12",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    input,
  ]);
  const { prepareTestSource } = await import(
    "../packages/media/processing/test-source.js"
  );
  await prepareTestSource(input, output);
  expect((await probeSource(output)).duration).toBeLessThanOrEqual(10.05);
  const frames = JSON.parse(
    await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_frames",
      "-show_entries",
      "frame=best_effort_timestamp_time,duration_time",
      "-of",
      "json",
      output,
    ]),
  ).frames;
  const last = frames.at(-1);
  expect(
    Number(last.best_effort_timestamp_time) + Number(last.duration_time),
  ).toBeLessThanOrEqual(10.05);
});
