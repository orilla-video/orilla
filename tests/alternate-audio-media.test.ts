import { beforeAll, afterAll, it, expect } from "vitest";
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
import { encodeAlternateAudio } from "../packages/media/audio/alternate-audio.js";
import { addAudioRenditions } from "../packages/core/assets/audio-playlist.js";
const run = promisify(execFile);
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "alternate-audio-media-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
async function source(
  name: string,
  expression: string,
  duration: number,
  channels = 1,
) {
  const path = join(dir, name + ".wav");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `aevalsrc=${expression}:s=48000:c=${channels === 6 ? "5.1" : channels === 2 ? "stereo" : "mono"}`,
    "-t",
    String(duration),
    "-c:a",
    "pcm_s16le",
    path,
  ]);
  return path;
}
async function pcm(path: string) {
  const { stdout } = await run(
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
      "-ac",
      "1",
      "-ar",
      "48000",
      "-f",
      "f32le",
      "-",
    ],
    { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 30000 },
  );
  return Array.from({ length: stdout.length / 4 }, (_, i) =>
    stdout.readFloatLE(i * 4),
  );
}
const rms = (samples: number[]) =>
  Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / samples.length);
const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
it("pads short audio with real decoded silence and preserves original bytes", async () => {
  const input = await source("short", "0.1*sin(2*PI*440*t)", 1),
    original = hash(await readFile(input));
  const out = await encodeAlternateAudio(input, join(dir, "short-out"), 3, {}),
    samples = await pcm(join(out.directory, "audio/index.m3u8"));
  expect(out.hasAudio).toBe(true);
  expect(out.audioChannels).toBe(1);
  expect(samples.length / 48000).toBeCloseTo(3, 1);
  expect(rms(samples.slice(4800, 24000))).toBeGreaterThan(0.04);
  expect(rms(samples.slice(96000, 120000))).toBeLessThan(0.0001);
  expect(
    out.inputFile.tracks?.some((t) => t.type === "audio" && t.channels === 1),
  ).toBe(true);
  expect(hash(await readFile(input))).toBe(original);
});
it("trims long audio using clip offset, including silence beyond the original", async () => {
  const input = await source(
    "two-tones",
    "if(lt(t\\,1)\\,0.1*sin(2*PI*440*t)\\,0.1*sin(2*PI*880*t))",
    3,
  );
  const out = await encodeAlternateAudio(input, join(dir, "trimmed"), 0.8, {
      startTime: 1.25,
    }),
    samples = await pcm(join(out.directory, "audio/index.m3u8"));
  expect(samples.length / 48000).toBeCloseTo(0.8, 1);
  const middle = samples.slice(4800, 28800);
  let crossings = 0;
  for (let i = 1; i < middle.length; i++)
    if (middle[i - 1] <= 0 && middle[i] > 0) crossings++;
  expect(crossings / 0.5).toBeGreaterThan(870);
  expect(crossings / 0.5).toBeLessThan(890);
  const silent = await encodeAlternateAudio(input, join(dir, "past-end"), 1, {
    startTime: 5,
  });
  expect(
    rms(await pcm(join(silent.directory, "audio/index.m3u8"))),
  ).toBeLessThan(0.0001);
});
it("normalizes the delivered interval and preserves multichannel output", async () => {
  const expression = Array.from(
    { length: 6 },
    (_, i) => `.005*sin(2*PI*${i === 3 ? 80 : 440 + i * 110}*t)`,
  ).join("|");
  const input = await source("six-channel", expression, 3, 6),
    out = await encodeAlternateAudio(input, join(dir, "normalized"), 2, {
      startTime: 1,
      normalizeAudio: true,
    });
  const path = join(out.directory, "audio/index.m3u8");
  const probe = JSON.parse(
    (
      await run(config.ffprobe, [
        "-v",
        "error",
        "-protocol_whitelist",
        "file,crypto,data",
        "-show_streams",
        "-of",
        "json",
        path,
      ])
    ).stdout,
  );
  expect(probe.streams[0].channels).toBe(6);
  expect(Number(probe.streams[0].sample_rate)).toBe(48000);
  const stats = JSON.parse(
    (
      await run(config.ffmpeg, [
        "-v",
        "error",
        "-nostdin",
        "-protocol_whitelist",
        "file,crypto,data",
        "-i",
        path,
        "-af",
        "loudnorm=I=-24:TP=-2:LRA=11:print_format=json:stats_file=-",
        "-f",
        "null",
        "-",
      ])
    ).stdout,
  );
  expect(Number(stats.input_i)).toBeGreaterThan(-25);
  expect(Number(stats.input_i)).toBeLessThan(-23);
});
it("rejects invalid ranges, missing audio and cancellation", async () => {
  const input = await source("bounds", "0.1*sin(2*PI*440*t)", 1);
  for (const duration of [0, -1, NaN, Infinity, 7201])
    await expect(
      encodeAlternateAudio(input, join(dir, "invalid"), duration, {}),
    ).rejects.toThrow();
  await expect(
    encodeAlternateAudio(input, join(dir, "negative"), 1, { startTime: -1 }),
  ).rejects.toThrow();
  await expect(
    encodeAlternateAudio(input, join(dir, "cancelled"), 1, {
      signal: AbortSignal.abort(),
    }),
  ).rejects.toThrow();
  const silent = join(dir, "silent.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x90:rate=24",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    silent,
  ]);
  await expect(
    encodeAlternateAudio(silent, join(dir, "missing"), 1, {}),
  ).rejects.toThrow();
});
it("advertises independent primary and external audio without disturbing subtitles or codec commas", () => {
  const text =
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",URI="text/captions.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",SUBTITLES="subs"\n720/index.m3u8\n';
  const result = addAudioRenditions(
    text,
    { name: "English", language_code: "en", max_channels: 2 },
    [
      { id: "123", name: "Español", language_code: "es", max_channels: 2 },
      {
        id: "456",
        name: "English commentary",
        language_code: "en",
        max_channels: 1,
      },
    ],
  );
  expect(result.files).toEqual([
    "presentation/audio/index.m3u8",
    "audio/123/index.m3u8",
    "audio/456/index.m3u8",
    "presentation/720/index.m3u8",
  ]);
  expect(result.text).toContain('URI="presentation/audio/index.m3u8"');
  expect(result.text).toContain(
    'NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2"',
  );
  expect(result.text).toContain(
    'NAME="Español",LANGUAGE="es",DEFAULT=NO,AUTOSELECT=YES,CHANNELS="2",URI="audio/123/index.m3u8"',
  );
  expect(result.text).toContain(
    'NAME="English commentary",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=NO',
  );
  expect(result.text).toContain(
    'CODECS="avc1.64001f,mp4a.40.2",SUBTITLES="subs",AUDIO="audio"',
  );
  expect(addAudioRenditions(text, {}, [])).toEqual({ text, files: [] });
});

it("separates published multiplexed HLS into independently decoded video and primary audio", async () => {
  const input = join(dir, "muxed.mp4");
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
    "2",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-c:a",
    "aac",
    input,
  ]);
  const original = await encodeVideo(input, join(dir, "muxed-hls"));
  const { splitAudioPresentation } = await import(
    "../packages/media/audio/audio-presentation.js"
  );
  const root = join(dir, "elementary"),
    files = await splitAudioPresentation(
      original.directory,
      original.variants,
      root,
    );
  expect(files).toContain("v180/index.m3u8");
  expect(files).toContain("audio/index.m3u8");
  for (const [file, type] of [
    ["v180/index.m3u8", "video"],
    ["audio/index.m3u8", "audio"],
  ] as const) {
    const probe = JSON.parse(
      (
        await run(config.ffprobe, [
          "-v",
          "error",
          "-protocol_whitelist",
          "file,crypto,data",
          "-show_streams",
          "-of",
          "json",
          join(root, file),
        ])
      ).stdout,
    );
    expect(
      probe.streams.map((s: { codec_type: string }) => s.codec_type),
    ).toEqual([type]);
    await run(config.ffmpeg, [
      "-v",
      "error",
      "-xerror",
      "-protocol_whitelist",
      "file,crypto,data",
      "-i",
      join(root, file),
      "-f",
      "null",
      "-",
    ]);
  }
  const samples = await pcm(join(root, "audio/index.m3u8")),
    middle = samples.slice(4800, 28800);
  let crossings = 0;
  for (let i = 1; i < middle.length; i++)
    if (middle[i - 1] <= 0 && middle[i] > 0) crossings++;
  expect(crossings / 0.5).toBeGreaterThan(430);
  expect(crossings / 0.5).toBeLessThan(450);
  // The decoded frame checksums must survive repackaging unchanged.
  const hashes = await Promise.all(
    [
      join(original.directory, "v180/index.m3u8"),
      join(root, "v180/index.m3u8"),
    ].map(async (path) =>
      (
        await run(config.ffmpeg, [
          "-v",
          "error",
          "-protocol_whitelist",
          "file,crypto,data",
          "-i",
          path,
          "-map",
          "0:v:0",
          "-f",
          "framemd5",
          "-",
        ])
      ).stdout
        .split("\n")
        .filter((l) => l && !l.startsWith("#"))
        .map((l) => l.split(",").at(-1)?.trim()),
    ),
  );
  expect(hashes[1]).toEqual(hashes[0]);
  await expect(
    splitAudioPresentation(
      original.directory,
      original.variants,
      join(dir, "abort-presentation"),
      AbortSignal.abort(),
    ),
  ).rejects.toThrow();
});
it("advertises the largest selectable audio bandwidth alongside each video variant", () => {
  const result = addAudioRenditions(
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720\nv720/index.m3u8\n",
    { max_channels: 1 },
    [{ id: "six", name: "Surround", language_code: "es", max_channels: 6 }],
  );
  expect(result.text).toContain("BANDWIDTH=1256000,RESOLUTION=1280x720");
});
it("keeps audio-only primary in-band so switching flushes the previously buffered language", () => {
  const result = addAudioRenditions(
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"\naudio/index.m3u8\n',
    { name: "English", language_code: "en", max_channels: 1 },
    [{ id: "es", name: "Español", language_code: "es", max_channels: 1 }],
  );
  const primary = result.text
    .split("\n")
    .find((line) => line.includes('NAME="English"'))!;
  expect(primary).not.toContain("URI=");
  expect(result.text).toContain("\npresentation/audio/index.m3u8\n");
  expect(result.text).toContain('URI="audio/es/index.m3u8"');
});
