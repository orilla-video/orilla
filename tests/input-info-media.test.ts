import { beforeAll, afterAll, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  probeSource,
  runMediaProcess,
} from "../packages/media/processing/encode.js";
import { config } from "../packages/core/infrastructure/config.js";
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "input-info-media-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
it("describes original coded video geometry and fractional frame rate before normalization", async () => {
  const file = join(dir, "anamorphic.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=blue:size=720x576:rate=30000/1001",
    "-t",
    "0.8",
    "-vf",
    "setsar=16/15",
    "-c:v",
    "libx264",
    "-threads",
    "2",
    file,
  ]);
  const source = await probeSource(file);
  expect(
    (source as typeof source & { inputFile?: unknown }).inputFile,
  ).toMatchObject({
    container_format: "mp4",
    tracks: [
      {
        type: "video",
        width: 720,
        height: 576,
        encoding: "h.264",
        frame_rate: 30000 / 1001,
      },
    ],
  });
});
it("describes PCM sample depth sample rate and channels without video fields", async () => {
  const file = join(dir, "stereo.wav");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=sample_rate=44100",
    "-ac",
    "2",
    "-t",
    "0.8",
    "-c:a",
    "pcm_s16le",
    file,
  ]);
  const source = await probeSource(file);
  expect((source as typeof source & { inputFile?: unknown }).inputFile).toEqual(
    {
      container_format: "wav",
      tracks: [
        {
          type: "audio",
          duration: 0.8,
          encoding: "pcm_s16le",
          channels: 2,
          sample_rate: 44100,
          sample_size: 16,
        },
      ],
    },
  );
});
it("excludes attached pictures and uses decoded duration for MP3 source information", async () => {
  const audio = join(dir, "audio.mp3"),
    cover = join(dir, "cover.jpg"),
    file = join(dir, "covered.mp3");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=sample_rate=48000",
    "-t",
    "1",
    audio,
  ]);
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
    audio,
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
    file,
  ]);
  const source = await probeSource(file);
  expect((source as typeof source & { inputFile?: unknown }).inputFile).toEqual(
    {
      container_format: "mp3",
      tracks: [
        {
          type: "audio",
          duration: 1,
          encoding: "mp3",
          channels: 1,
          sample_rate: 48000,
        },
      ],
    },
  );
});
for (const format of ["mov", "3gp"])
  it(`keeps ${format} container identity rather than reporting every ISO media file as MP4`, async () => {
    const file = join(dir, `container.${format}`);
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=blue:size=320x240:rate=24",
      "-t",
      "0.8",
      "-c:v",
      "libx264",
      "-threads",
      "2",
      file,
    ]);
    const source = await probeSource(file);
    expect(
      (source as typeof source & { inputFile: { container_format: string } })
        .inputFile.container_format,
    ).toBe(format);
  });
