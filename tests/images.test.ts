import { beforeAll, afterAll, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizeImage,
  renderImage,
} from "../packages/media/processing/images.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
import { config } from "../packages/core/infrastructure/config.js";
let dir: string, source: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "images-test-"));
  source = join(dir, "source.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=30",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    source,
  ]);
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});
it("normalizes defaults, explicit zero, formats and rejects unsupported or unbounded transforms", () => {
  expect(normalizeImage("thumbnail", "jpg", {}, 2, 0)).toMatchObject({
    time: 0,
  });
  expect(normalizeImage("thumbnail", "png", {}, 2)).toMatchObject({ time: 1 });
  expect(
    normalizeImage(
      "thumbnail",
      "webp",
      { time: "0", width: "100", flip_h: "false" },
      2,
    ),
  ).toMatchObject({ time: 0, width: 100, flip_h: false });
  for (const p of [
    { time: 2 },
    { time: -1 },
    { time: "NaN" },
    { width: 0 },
    { width: 9000 },
    { width: [] },
    { rotate: 5 },
    { fit_mode: "crop", width: 10 },
    { fit_mode: "smartcrop", width: 10, height: 10 },
    { latest: true },
    { foo: 1 },
  ])
    expect(() => normalizeImage("thumbnail", "jpg", p, 2)).toThrow();
  for (const p of [
    { end: 0.1 },
    { fps: 31 },
    { width: 641 },
    { start: -1 },
    { end: 11 },
  ])
    expect(() => normalizeImage("animated", "gif", p, 20)).toThrow();
  expect(normalizeImage("animated", "webp", {}, 2)).toMatchObject({
    start: 0,
    end: 2,
    fps: 15,
    width: 320,
  });
  expect(() =>
    normalizeImage("storyboard", "jpg", { asset_start_time: 2 }, 2),
  ).toThrow();
});
it("encodes actual thumbnail formats and fit geometry", async () => {
  for (const [ext, mode, w, h] of [
    ["jpg", "preserve", 100, 56],
    ["png", "stretch", 100, 100],
    ["webp", "crop", 100, 100],
    ["png", "pad", 100, 100],
  ] as const) {
    const output = join(dir, `${mode}.${ext}`);
    await renderImage(
      source,
      output,
      normalizeImage(
        "thumbnail",
        ext,
        { width: 100, height: 100, fit_mode: mode, time: 0 },
        2,
      ),
    );
    const data = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        output,
      ]),
    );
    expect(data.streams[0]).toMatchObject({
      width: w,
      height: h,
      codec_name: ext === "jpg" ? "mjpeg" : ext,
    });
  }
  for (const ext of ["jpg", "webp", "png"])
    for (const size of [1, 101]) {
      const output = join(dir, `odd-${size}.${ext}`);
      await renderImage(
        source,
        output,
        normalizeImage(
          "thumbnail",
          ext,
          { width: size, height: size, fit_mode: "pad" },
          2,
        ),
      );
      expect(
        JSON.parse(
          await runMediaProcess(config.ffprobe, [
            "-v",
            "error",
            "-show_streams",
            "-of",
            "json",
            output,
          ]),
        ).streams[0],
      ).toMatchObject({ width: size, height: size });
    }
  for (const time of [1.98, 1.999]) {
    const output = join(dir, `last-${time}.png`);
    await renderImage(
      source,
      output,
      normalizeImage("thumbnail", "png", { time }, 2),
    );
    expect(
      JSON.parse(
        await runMediaProcess(config.ffprobe, [
          "-v",
          "error",
          "-show_streams",
          "-of",
          "json",
          output,
        ]),
      ).streams[0],
    ).toMatchObject({ width: 320, height: 180 });
  }
  const sparse = join(dir, "sparse.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=0.5",
    "-t",
    "4",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    sparse,
  ]);
  const sparseImage = join(dir, "sparse.png");
  await renderImage(
    sparse,
    sparseImage,
    normalizeImage("thumbnail", "png", { time: 3.9 }, 4),
  );
  expect(
    JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        sparseImage,
      ]),
    ).streams[0],
  ).toMatchObject({ width: 320, height: 180 });
  const output = join(dir, "rotate.png");
  await renderImage(
    source,
    output,
    normalizeImage("thumbnail", "png", { rotate: 90, flip_h: true }, 2),
  );
  expect(
    JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        output,
      ]),
    ).streams[0],
  ).toMatchObject({ width: 180, height: 320 });
});
it("renders animations and a storyboard whose tile coordinates fit the image", async () => {
  for (const ext of ["gif", "webp"]) {
    const output = join(dir, `animated.${ext}`);
    const metadata = await renderImage(
      source,
      output,
      normalizeImage("animated", ext, { width: 160, end: 1, fps: 10 }, 2),
    );
    expect(metadata).toMatchObject({ width: 160, height: 90 });
    if (ext === "gif")
      expect(
        JSON.parse(
          await runMediaProcess(config.ffprobe, [
            "-v",
            "error",
            "-count_frames",
            "-show_streams",
            "-of",
            "json",
            output,
          ]),
        ).streams[0],
      ).toMatchObject({ width: 160, height: 90, nb_read_frames: "10" });
  }
  const output = join(dir, "storyboard.png");
  const metadata = await renderImage(
    source,
    output,
    normalizeImage("storyboard", "png", {}, 2),
  );
  expect(metadata.tiles).toHaveLength(50);
  expect(metadata.tiles![0]).toEqual({ start: 0, x: 0, y: 0 });
  expect(metadata.tiles![49].start).toBeCloseTo(1.96);
  expect(metadata.tiles![49].x + metadata.tile_width!).toBe(metadata.width);
  expect(metadata.tiles![49].y + metadata.tile_height!).toBe(metadata.height);
  expect(
    JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        output,
      ]),
    ).streams[0],
  ).toMatchObject({ width: metadata.width, height: metadata.height });
});
