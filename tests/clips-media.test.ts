import { beforeAll, afterAll, it, expect } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "clips-media-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
it("trims intersecting cues and inline times while retaining identifiers, settings and styles", async () => {
  const { clipCaptions } = await import(
    "../packages/media/processing/clips.js"
  );
  const source = Buffer.from(
    "WEBVTT\n\nSTYLE\n::cue { color: yellow }\n\nbefore\n00:00:00.000 --> 00:00:01.000\nBefore\n\noverlap\n00:00:01.000 --> 00:00:04.000 align:start\n<00:00:01.100>One <00:00:02.000>two <00:00:03.500>three\n\nafter\n00:00:04.000 --> 00:00:05.000\nAfter\n",
  );
  const result = clipCaptions(source, 1.5, 3.25);
  expect(result.cues).toBe(1);
  expect(result.text).toContain(
    "overlap\n00:00:00.000 --> 00:00:01.750 align:start",
  );
  expect(result.text).toContain("One <00:00:00.500>two three");
  expect(result.text).toContain("STYLE\n::cue { color: yellow }");
  expect(result.text).not.toContain("Before");
  expect(result.text).not.toContain("After");
  expect(result.text).toContain("X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0");
});
it("keeps a valid empty text track when no cues intersect and rejects invalid ranges", async () => {
  const { clipCaptions } = await import(
    "../packages/media/processing/clips.js"
  );
  const source = Buffer.from(
    "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nFirst\n",
  );
  expect(clipCaptions(source, 1, 2)).toEqual({
    text: "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n",
    cues: 0,
  });
  for (const [start, end] of [
    [-1, 1],
    [0, 0.49],
    [2, 1],
    [NaN, 2],
    [0, Infinity],
  ])
    expect(() => clipCaptions(source, start, end)).toThrow();
});
it("cuts fractional frame boundaries with matching audio and no frames from outside the interval", async () => {
  const { trimVideo } = await import("../packages/media/processing/clips.js");
  const source = join(dir, "source.mp4"),
    out = join(dir, "clip.mp4");
  // First second red, second green, third blue; the requested interval lies within green.
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=160x120:r=30:d=1",
    "-f",
    "lavfi",
    "-i",
    "color=lime:s=160x120:r=30:d=1",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=160x120:r=30:d=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=880:duration=3",
    "-filter_complex",
    "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map",
    "[v]",
    "-map",
    "3:a",
    "-c:v",
    "libx264",
    "-g",
    "90",
    "-threads",
    "2",
    "-c:a",
    "aac",
    source,
  ]);
  await trimVideo(source, out, 1.2, 1.9);
  const info = JSON.parse(
    await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-show_streams",
      "-show_format",
      "-of",
      "json",
      out,
    ]),
  );
  expect(info.streams.map((s: { codec_type: string }) => s.codec_type)).toEqual(
    ["video", "audio"],
  );
  expect(Number(info.streams[0].nb_frames)).toBe(21);
  expect(Number(info.format.duration)).toBeCloseTo(0.7, 1);
  expect(Math.abs(Number(info.streams[0].start_time))).toBeLessThan(0.034);
  expect(Math.abs(Number(info.streams[1].start_time))).toBeLessThan(0.034);
  const raw = join(dir, "pixels.rgb");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-i",
    out,
    "-vf",
    "scale=1:1",
    "-pix_fmt",
    "rgb24",
    "-f",
    "rawvideo",
    raw,
  ]);
  const pixels = await readFile(raw);
  expect(pixels.length).toBe(63);
  for (let i = 0; i < pixels.length; i += 3) {
    expect(pixels[i]).toBeLessThan(20);
    expect(pixels[i + 1]).toBeGreaterThan(230);
    expect(pixels[i + 2]).toBeLessThan(20);
  }
  await expect(
    trimVideo(source, join(dir, "bad.mp4"), 2.8, 3.5),
  ).rejects.toThrow();
}, 30000);
it("preserves silent sources and the minimum half-second clip", async () => {
  const { trimVideo } = await import("../packages/media/processing/clips.js");
  const source = join(dir, "silent.mp4"),
    out = join(dir, "silent-clip.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x120:rate=30",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-threads",
    "2",
    source,
  ]);
  await trimVideo(source, out, 0.5, 1);
  const info = JSON.parse(
    await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-show_streams",
      "-of",
      "json",
      out,
    ]),
  );
  expect(info.streams).toHaveLength(1);
  expect(Number(info.streams[0].nb_frames)).toBe(15);
});
it("drops cues and inline markers collapsed by millisecond quantization", async () => {
  const { clipCaptions } = await import(
    "../packages/media/processing/clips.js"
  );
  const { normalizeCaptions } = await import(
    "../packages/media/processing/captions.js"
  );
  const tiny = clipCaptions(
    Buffer.from("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nBoundary\n"),
    0.9999,
    1.5,
  );
  expect(tiny.cues).toBe(0);
  expect(() =>
    normalizeCaptions(Buffer.from(tiny.text), { allowEmpty: true }),
  ).not.toThrow();
  const markers = clipCaptions(
    Buffer.from(
      "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n<00:00:01.000>Start <00:00:01.250>Middle <00:00:01.500>End\n",
    ),
    0.9999,
    1.5001,
  );
  expect(markers.text).not.toContain("<00:00:00.000>");
  expect(markers.text).not.toContain("<00:00:00.500>");
  expect(markers.text).toContain("<00:00:00.250>");
});
it("accepts decimal half-second intervals while rejecting genuinely shorter cuts", async () => {
  const { validateClipRange } = await import(
    "../packages/media/processing/clips.js"
  );
  for (const [start, end] of [
    [0.2, 0.7],
    [0.7, 1.2],
    [6000.2, 6000.7],
  ])
    expect(() => validateClipRange(start, end, 7200)).not.toThrow();
  expect(() => validateClipRange(0.2, 0.69999999, 5)).toThrow();
});
