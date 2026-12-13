import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../packages/core/infrastructure/config.js";
import {
  encodeVideo,
  InvalidMediaError,
  probeVideo,
  runMediaProcess,
} from "../packages/media/processing/encode.js";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "encoding-test-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
async function fixture(
  name: string,
  size: string,
  audio: boolean,
  duration = "1.5",
) {
  const path = join(dir, `${name}.mp4`);
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${size}:rate=30`,
    ...(audio
      ? ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"]
      : []),
    "-t",
    duration,
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-pix_fmt",
    "yuv420p",
    ...(audio ? ["-c:a", "aac", "-shortest"] : ["-an"]),
    path,
  ]);
  return path;
}
describe("real FFmpeg VOD encoding", () => {
  it("rejects corrupt sources rather than publishing an empty asset", async () => {
    const path = join(dir, "corrupt.mp4");
    await writeFile(path, "not media");
    await expect(
      encodeVideo(path, join(dir, "corrupt-output")),
    ).rejects.toBeInstanceOf(InvalidMediaError);
  });
  it("rejects uploaded playlists that could reference network or local resources", async () => {
    const path = join(dir, "untrusted.m3u8");
    await writeFile(
      path,
      "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nhttp://127.0.0.1:1/private.ts\n#EXT-X-ENDLIST\n",
    );
    await expect(
      encodeVideo(path, join(dir, "untrusted-output")),
    ).rejects.toBeInstanceOf(InvalidMediaError);
  });
  it("produces decodable fMP4 HLS with AAC and independently aligned 6-second segments", async () => {
    const input = await fixture("audio", "640x360", true, "6.5");
    const output = await encodeVideo(input, join(dir, "audio-output"));
    expect(output.variants).toEqual([
      {
        name: "v360",
        width: 640,
        height: 360,
        bandwidth: 928000,
        frameRate: 30,
      },
    ]);
    expect(output.files).toContain("v360/init.mp4");
    expect(output.files).toContain("poster.jpg");
    const list = await readFile(
      join(output.directory, "v360/index.m3u8"),
      "utf8",
    );
    expect(list).toContain("#EXTINF:6.000000");
    expect(list).toContain("#EXT-X-ENDLIST");
    const raw = await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-show_streams",
      "-of",
      "json",
      join(output.directory, "v360/index.m3u8"),
    ]);
    const streams = JSON.parse(raw).streams;
    expect(
      streams.find((s: { codec_type: string }) => s.codec_type === "video")
        .codec_name,
    ).toBe("h264");
    expect(
      streams.find((s: { codec_type: string }) => s.codec_type === "audio")
        .codec_name,
    ).toBe("aac");
    const keys = await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-skip_frame",
      "nokey",
      "-show_frames",
      "-show_entries",
      "frame=best_effort_timestamp_time",
      "-of",
      "json",
      join(output.directory, "v360/index.m3u8"),
    ]);
    expect(
      JSON.parse(keys).frames.some(
        (f: { best_effort_timestamp_time: string }) =>
          Math.abs(Number(f.best_effort_timestamp_time) - 6) < 0.15,
      ),
    ).toBe(true);
  }, 60_000);
  it("handles no-audio low-resolution files without upscaling", async () => {
    const output = await encodeVideo(
      await fixture("small", "160x120", false),
      join(dir, "small-output"),
    );
    expect(output.variants).toEqual([
      {
        name: "v120",
        width: 160,
        height: 120,
        bandwidth: 800000,
        frameRate: 30,
      },
    ]);
    expect(
      (await probeVideo(join(output.directory, "v120/index.m3u8"))).hasAudio,
    ).toBe(false);
  }, 30_000);
  it("preserves portrait orientation and avoids upscaling", async () => {
    const output = await encodeVideo(
      await fixture("portrait", "180x320", false),
      join(dir, "portrait-output"),
    );
    expect(output.variants[0].width).toBe(180);
    expect(output.variants[0].height).toBe(320);
    const poster = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        join(output.directory, "poster.jpg"),
      ]),
    ).streams[0];
    expect(poster.height).toBeGreaterThan(poster.width);
  }, 30_000);
  it("fits ultra-wide video within both axes and deduplicates source-sized renditions", async () => {
    const output = await encodeVideo(
      await fixture("wide", "1280x240", false),
      join(dir, "wide-output"),
    );
    const sizes = output.variants.map((v) => `${v.width}x${v.height}`);
    expect(new Set(sizes).size).toBe(sizes.length);
    expect(output.variants.length).toBe(3);
    for (const v of output.variants) {
      expect(v.width).toBeLessThanOrEqual(1280);
      expect(v.height).toBeLessThanOrEqual(240);
      expect(v.width).toBeLessThanOrEqual(1920);
      expect(v.height).toBeLessThanOrEqual(1080);
      expect(v.width % 2).toBe(0);
      expect(v.height % 2).toBe(0);
    }
  }, 30_000);
  it("builds all four bounded profiles for a 1080p source", async () => {
    const output = await encodeVideo(
      await fixture("full-hd", "1920x1080", false, "0.3"),
      join(dir, "full-hd-output"),
    );
    expect(output.variants.map((v) => v.height)).toEqual([360, 480, 720, 1080]);
    expect(output.variants.map((v) => v.bandwidth)).toEqual([
      800000, 1400000, 2800000, 5000000,
    ]);
    expect(
      output.variants.every((v) => v.width <= 1920 && v.height <= 1080),
    ).toBe(true);
  }, 30_000);
  it("normalizes anamorphic sample aspect ratio without stretching the image", async () => {
    const input = join(dir, "anamorphic.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x240:rate=30",
      "-t",
      "1",
      "-vf",
      "setsar=2/1",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      "-an",
      input,
    ]);
    const output = await encodeVideo(input, join(dir, "anamorphic-output"));
    expect(output.variants[0].width).toBe(320);
    expect(output.variants[0].height).toBe(120);
    const raw = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        join(output.directory, "v120/index.m3u8"),
      ]),
    ).streams[0];
    expect(raw.sample_aspect_ratio).toBe("1:1");
    expect(raw.display_aspect_ratio).toBe("8:3");
  }, 30_000);
  it("cancels an active subprocess and reaps it", async () => {
    const controller = new AbortController();
    const running = runMediaProcess(
      config.ffmpeg,
      [
        "-v",
        "error",
        "-re",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=160x120:rate=30",
        "-f",
        "null",
        "-",
      ],
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 100);
    await expect(running).rejects.toThrow("cancelled");
  });
});
