import { beforeAll, afterAll, it, expect } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../packages/core/infrastructure/config.js";
import {
  encodeVideo,
  runMediaProcess,
} from "../packages/media/processing/encode.js";
import { encodeStatic } from "../packages/media/processing/static.js";
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "video-profiles-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
async function fixture(
  name: string,
  size: string,
  rate: string,
  duration = "1",
  filter?: string,
) {
  const path = join(dir, name + ".mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${size}:rate=${rate}`,
    "-t",
    duration,
    ...(filter
      ? [
          "-vf",
          filter,
          "-fps_mode",
          "passthrough",
          "-enc_time_base:v",
          "filter",
        ]
      : []),
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "2",
    path,
  ]);
  return path;
}
async function frames(path: string) {
  const data = JSON.parse(
    await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-select_streams",
      "V:0",
      "-show_frames",
      "-show_entries",
      "frame=best_effort_timestamp_time,key_frame",
      "-of",
      "json",
      path,
    ]),
  );
  return data.frames as Array<{
    best_effort_timestamp_time: string;
    key_frame: number;
  }>;
}
it("preserves fractional and 60/120 fps cadence in real HLS instead of forcing 30", async () => {
  for (const rate of ["24000/1001", "30000/1001", "60000/1001", "60", "120"]) {
    const input = await fixture(
      "fps-" + rate.replace("/", "-"),
      "320x180",
      rate,
    );
    const output = await encodeVideo(
      input,
      join(dir, "out-" + rate.replace("/", "-")),
    );
    const original = await frames(input),
      encoded = await frames(
        join(output.directory, output.variants[0].name, "index.m3u8"),
      );
    expect(encoded.length).toBe(original.length);
    expect(
      Number(encoded.at(-1)!.best_effort_timestamp_time) -
        Number(encoded[0].best_effort_timestamp_time),
    ).toBeCloseTo(
      Number(original.at(-1)!.best_effort_timestamp_time) -
        Number(original[0].best_effort_timestamp_time),
      4,
    );
    const expected = rate.includes("/")
      ? Number(rate.split("/")[0]) / 1001
      : Number(rate);
    expect(output.variants[0].frameRate).toBeCloseTo(expected, 3);
    expect(
      await readFile(join(output.directory, "master.m3u8"), "utf8"),
    ).toContain(`FRAME-RATE=${expected.toFixed(3)}`);
  }
}, 60000);
it("preserves variable frame timestamps and keeps static MP4 consistent with HLS", async () => {
  const input = await fixture(
    "vfr",
    "320x180",
    "60",
    "2",
    "select='if(lt(t,1),not(mod(n,4)),1)'",
  );
  const output = await encodeVideo(input, join(dir, "vfr-output"));
  const original = await frames(input),
    encoded = await frames(
      join(output.directory, output.variants[0].name, "index.m3u8"),
    );
  expect(output.variants[0].frameRate).toBe(60);
  expect(encoded.length).toBe(original.length);
  for (let i = 1; i < original.length; i++)
    expect(
      Number(encoded[i].best_effort_timestamp_time) -
        Number(encoded[0].best_effort_timestamp_time),
    ).toBeCloseTo(
      Number(original[i].best_effort_timestamp_time) -
        Number(original[0].best_effort_timestamp_time),
      4,
    );
  const file = join(dir, "vfr-static.mp4");
  await encodeStatic(input, file, "highest", output.variants);
  const staticFrames = await frames(file);
  expect(staticFrames.length).toBe(original.length);
  for (let i = 1; i < original.length; i++)
    expect(
      Number(staticFrames[i].best_effort_timestamp_time) -
        Number(staticFrames[0].best_effort_timestamp_time),
    ).toBeCloseTo(
      Number(original[i].best_effort_timestamp_time) -
        Number(original[0].best_effort_timestamp_time),
      4,
    );
}, 60000);
it("honors requested resolution ceiling through real 4K output without upscaling", async () => {
  const input = await fixture("uhd", "3840x2160", "60", "0.3");
  for (const tier of ["1080p", "1440p", "2160p"] as const) {
    const output = await encodeVideo(input, join(dir, "uhd-" + tier), {
      maxResolutionTier: tier,
    });
    const highest = output.variants.at(-1)!;
    expect(highest.height).toBe(parseInt(tier));
    expect(highest.frameRate).toBeCloseTo(60, 3);
    const raw = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        join(output.directory, highest.name, "index.m3u8"),
      ]),
    );
    expect(raw.streams[0]).toMatchObject({
      width: (parseInt(tier) * 16) / 9,
      height: parseInt(tier),
      codec_name: "h264",
    });
    expect(raw.streams[0].avg_frame_rate).toBe("60/1");
  }
  const small = await encodeVideo(
    await fixture("small", "320x180", "30"),
    join(dir, "small-4k"),
    { maxResolutionTier: "2160p" },
  );
  expect(small.variants).toHaveLength(1);
  expect(small.variants[0]).toMatchObject({ width: 320, height: 180 });
}, 120000);
it("normalizes nonstandard cadence rather than advertising unsupported frame rates", async () => {
  for (const rate of ["2", "150"]) {
    const output = await encodeVideo(
      await fixture("nonstandard-" + rate, "160x90", rate, "1"),
      join(dir, "nonstandard-out-" + rate),
    );
    const encoded = await frames(
      join(output.directory, output.variants[0].name, "index.m3u8"),
    );
    expect(output.variants[0].frameRate).toBe(30);
    expect(encoded.length).toBeGreaterThanOrEqual(25);
    expect(encoded.length).toBeLessThanOrEqual(31);
  }
}, 60000);

it("aligns 60 fps audio/video keyframes across ABR variants at the six-second boundary", async () => {
  const input = join(dir, "aligned.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=854x480:rate=60",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "6.2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "2",
    "-c:a",
    "aac",
    input,
  ]);
  const output = await encodeVideo(input, join(dir, "aligned"));
  expect(output.variants).toHaveLength(2);
  const keyTimes: number[][] = [];
  for (const variant of output.variants) {
    const playlist = join(output.directory, variant.name, "index.m3u8");
    const values = await frames(playlist);
    const origin = Number(values[0].best_effort_timestamp_time);
    keyTimes.push(
      values
        .filter((v) => v.key_frame)
        .map((v) => Number(v.best_effort_timestamp_time) - origin),
    );
    expect(await readFile(playlist, "utf8")).toContain("#EXTINF:6.000000");
    const streams = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        playlist,
      ]),
    ).streams;
    const video = streams.find((s: any) => s.codec_type === "video"),
      audio = streams.find((s: any) => s.codec_type === "audio");
    expect(video.avg_frame_rate).toBe("60/1");
    expect(audio.codec_name).toBe("aac");
    expect(
      Math.abs(Number(video.start_time) - Number(audio.start_time)),
    ).toBeLessThan(0.1);
  }
  expect(keyTimes[0]).toEqual(keyTimes[1]);
  expect(keyTimes[0][1]).toBeCloseTo(6, 4);
}, 60000);
it("caps high-resolution 120 fps at 60 under the local policy, including static files", async () => {
  const input = await fixture("2k120", "2560x1440", "120", "0.2");
  const output = await encodeVideo(input, join(dir, "2k120"), {
    maxResolutionTier: "1440p",
  });
  expect(output.variants.every((v) => v.frameRate === 60)).toBe(true);
  const file = join(dir, "2k120-static.mp4");
  await encodeStatic(input, file, "highest", output.variants);
  const streams = JSON.parse(
    await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-show_streams",
      "-of",
      "json",
      file,
    ]),
  ).streams;
  expect(streams[0]).toMatchObject({
    width: 2560,
    height: 1440,
    avg_frame_rate: "60/1",
  });
}, 60000);
it("uses average input FPS for normalization while reporting VFR peak FPS", async () => {
  const input = await fixture(
    "vfr-peak",
    "320x180",
    "150",
    "2",
    "select='if(lt(t,1.8),not(mod(n,5)),1)'",
  );
  const output = await encodeVideo(input, join(dir, "vfr-peak"));
  const original = await frames(input),
    encoded = await frames(
      join(output.directory, output.variants[0].name, "index.m3u8"),
    );
  expect(encoded.length).toBe(original.length);
  expect(output.variants[0].frameRate).toBeCloseTo(150, 3);
}, 60000);
it("preserves VFR end times in both Matroska-to-HLS playlists and sparse MP4 downloads", async () => {
  for (const ext of ["mkv", "mp4"]) {
    const rate = ext === "mkv" ? "60" : "30",
      input = join(dir, "duration-vfr." + ext);
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=size=160x90:rate=${rate}`,
      "-t",
      "3",
      "-vf",
      ext === "mkv"
        ? "select='if(lt(t,1),not(mod(n,4)),1)'"
        : "select='if(lt(t,1),1,not(mod(n,30)))'",
      "-fps_mode",
      "passthrough",
      "-enc_time_base:v",
      "filter",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "1",
      input,
    ]);
    const source = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_format",
        "-of",
        "json",
        input,
      ]),
    );
    const output = await encodeVideo(input, join(dir, "duration-vfr-" + ext));
    const playlist = join(
      output.directory,
      output.variants[0].name,
      "index.m3u8",
    );
    const advertised = [
      ...(await readFile(playlist, "utf8")).matchAll(/#EXTINF:([\d.]+)/g),
    ].reduce((sum, m) => sum + Number(m[1]), 0);
    expect(advertised).toBeCloseTo(Number(source.format.duration), 1);
    const file = join(dir, "duration-static-" + ext + ".mp4");
    await encodeStatic(input, file, "highest", output.variants);
    const probe = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_format",
        "-of",
        "json",
        file,
      ]),
    );
    expect(Number(probe.format.duration)).toBeCloseTo(
      Number(source.format.duration),
      1,
    );
  }
}, 60000);
it("measures average cadence when Matroska declares a nominal rate that exceeds the actual average", async () => {
  const input = join(dir, "vfr-average.mkv");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x90:rate=150",
    "-t",
    "2",
    "-vf",
    "select='if(lt(t,1.8),not(mod(n,5)),1)'",
    "-fps_mode",
    "passthrough",
    "-enc_time_base:v",
    "filter",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "1",
    input,
  ]);
  const output = await encodeVideo(input, join(dir, "vfr-average"));
  const original = await frames(input),
    encoded = await frames(
      join(output.directory, output.variants[0].name, "index.m3u8"),
    );
  expect(original).toHaveLength(84);
  expect(encoded.length).toBe(original.length);
}, 60000);
it("preserves 120 fps at the normalization boundary with millisecond source timestamps", async () => {
  const input = join(dir, "120-boundary.mkv");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x90:rate=120",
    "-frames:v",
    "121",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "1",
    input,
  ]);
  const output = await encodeVideo(input, join(dir, "120-boundary"));
  expect(
    await frames(join(output.directory, output.variants[0].name, "index.m3u8")),
  ).toHaveLength(121);
}, 60000);
