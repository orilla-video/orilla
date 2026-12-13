import { beforeAll, afterAll, it, expect } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeVideo,
  probeSource,
  runMediaProcess,
  InvalidMediaError,
} from "../packages/media/processing/encode.js";
import {
  encodeStatic,
  SkippedRendition,
} from "../packages/media/processing/static.js";
import { encodeMaster } from "../packages/media/processing/master.js";
import { trimVideo } from "../packages/media/processing/clips.js";
import { config } from "../packages/core/infrastructure/config.js";
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "audio-only-media-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
async function fixture(ext: string, channels = 1) {
  const input = join(dir, `source-${channels}.${ext}`);
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `aevalsrc=${Array.from({ length: channels }, (_, i) => `0.005*sin(2*PI*${440 + i * 110}*t)`).join("|")}:s=48000:c=${channels === 1 ? "mono" : channels === 6 ? "5.1" : "stereo"}`,
    "-t",
    "8",
    input,
  ]);
  return input;
}
// Independent output inspection does not reuse the source classifier.
async function inspect(path: string) {
  const data = JSON.parse(
    await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-show_format",
      "-show_streams",
      "-of",
      "json",
      path,
    ]),
  );
  expect(
    data.streams.filter(
      (s: { codec_type: string }) => s.codec_type === "video",
    ),
  ).toHaveLength(0);
  expect(
    data.streams.filter(
      (s: { codec_type: string }) => s.codec_type === "audio",
    ),
  ).toHaveLength(1);
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-xerror",
    "-i",
    path,
    "-map",
    "0:a:0",
    "-f",
    "null",
    "-",
  ]);
  return data;
}
for (const ext of ["mp3", "wav", "flac", "m4a", "ogg", "aac"])
  it(`publishes playable audio-only HLS from ${ext}`, async () => {
    const input = await fixture(ext);
    if (ext === "mp3") expect((await probeSource(input)).duration).toBe(8);
    const bytes = await readFile(input),
      out = await encodeVideo(input, join(dir, `hls-${ext}`));
    const master = await readFile(join(out.directory, "master.m3u8"), "utf8");
    expect(master).toContain('CODECS="mp4a.40.2"');
    expect(master).not.toMatch(/RESOLUTION=|FRAME-RATE=/);
    expect(out.files).not.toContain("poster.jpg");
    const media = await inspect(join(out.directory, "audio/index.m3u8"));
    expect(Math.abs(Number(media.format.duration) - 8)).toBeLessThan(0.15);
    expect(media.streams[0].channels).toBe(1);
    expect(await readFile(input)).toEqual(bytes);
  }, 60000);
it("ignores attached artwork while retaining stereo and normalizing HLS/static/master/clip from audio", async () => {
  const input = await fixture("mp3", 2),
    cover = join(dir, "cover.jpg"),
    attached = join(dir, "artwork.mp3");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=blue:size=64x64",
    "-frames:v",
    "1",
    "-threads",
    "1",
    cover,
  ]);
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-i",
    input,
    "-i",
    cover,
    "-map",
    "0:a:0",
    "-map",
    "1:v:0",
    "-c",
    "copy",
    "-id3v2_version",
    "3",
    "-disposition:v:0",
    "attached_pic",
    attached,
  ]);
  const source = await probeSource(attached);
  expect(source.width).toBe(0);
  expect(source.height).toBe(0);
  const out = await encodeVideo(attached, join(dir, "normalized"), {
      normalizeAudio: true,
    }),
    hls = join(out.directory, "audio/index.m3u8");
  await inspect(hls);
  const level = JSON.parse(
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-i",
      hls,
      "-af",
      "loudnorm=I=-24:TP=-2:LRA=11:print_format=json:stats_file=-",
      "-f",
      "null",
      "-",
    ]),
  );
  expect(Number(level.input_i)).toBeGreaterThanOrEqual(-25);
  expect(Number(level.input_i)).toBeLessThanOrEqual(-23);
  const m4a = join(dir, "static.m4a"),
    master = join(dir, "master.mp4"),
    clip = join(dir, "clip.mp4");
  await encodeStatic(
    attached,
    m4a,
    "audio-only",
    out.variants,
    undefined,
    true,
  );
  await encodeMaster(attached, master, out.variants, undefined, true);
  await trimVideo(attached, clip, 1, 5);
  for (const path of [m4a, master, clip]) {
    const result = await inspect(path);
    expect(result.streams[0].channels).toBe(2);
    expect(
      Math.abs(Number(result.format.duration) - (path === clip ? 4 : 8)),
    ).toBeLessThan(path === clip ? 0.1 : 0.15);
  }
  await expect(
    encodeStatic(attached, join(dir, "highest.mp4"), "highest", out.variants),
  ).rejects.toBeInstanceOf(SkippedRendition);
  await expect(
    encodeStatic(attached, join(dir, "720.mp4"), "720p", out.variants),
  ).rejects.toThrow("NO_VIDEO_RENDITION");
}, 90000);
it("preserves six channels in pure audio HLS and rejects corrupt or cancelled sources", async () => {
  const input = await fixture("wav", 6),
    out = await encodeVideo(input, join(dir, "six-channel"));
  expect(
    (await inspect(join(out.directory, "audio/index.m3u8"))).streams[0]
      .channels,
  ).toBe(6);
  const corrupt = join(dir, "corrupt.wav");
  await writeFile(corrupt, "not media");
  await expect(
    encodeVideo(corrupt, join(dir, "corrupt")),
  ).rejects.toBeInstanceOf(InvalidMediaError);
  const controller = new AbortController();
  controller.abort();
  await expect(
    encodeVideo(input, join(dir, "aborted"), { signal: controller.signal }),
  ).rejects.toThrow();
}, 60000);
it("measures the decoded audio timeline instead of trusting variable-bitrate ADTS duration estimates", async () => {
  const input = join(dir, "changing-bitrate.aac");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    String.raw`aevalsrc=if(gte(t\,6)\,0.5*sin(2*PI*440*t)\,0):s=48000`,
    "-t",
    "8",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    input,
  ]);
  const source = await probeSource(input);
  expect(Math.abs(source.duration - 8)).toBeLessThan(0.15);
  const out = await encodeVideo(input, join(dir, "changing-bitrate"));
  expect(Math.abs(out.duration - 8)).toBeLessThan(0.15);
  await inspect(join(out.directory, "audio/index.m3u8"));
}, 60000);
it("retains multichannel clip quality and resamples the independent child source to 48kHz", async () => {
  const input = join(dir, "six-44100.wav"),
    clip = join(dir, "six-clip.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc=0.2*sin(2*PI*440*t)|0.2*sin(2*PI*660*t)|0.2*sin(2*PI*880*t)|0.2*sin(2*PI*80*t)|0.2*sin(2*PI*550*t)|0.2*sin(2*PI*770*t):s=44100:c=5.1",
    "-t",
    "8",
    input,
  ]);
  await trimVideo(input, clip, 1, 5);
  const result = await inspect(clip);
  expect(result.streams[0].sample_rate).toBe("48000");
  expect(result.streams[0].channels).toBe(6);
  expect(Number(result.streams[0].bit_rate)).toBeGreaterThan(330000);
  expect(Math.abs(Number(result.format.duration) - 4)).toBeLessThan(0.1);
}, 60000);
