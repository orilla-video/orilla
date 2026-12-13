import { beforeAll, afterAll, it, expect } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMediaProcess } from "../packages/media/processing/encode.js";
import { config } from "../packages/core/infrastructure/config.js";
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "overlay-media-"));
  for (const [color, name] of [
    ["blue", "video"],
    ["red", "red"],
    ["lime", "green"],
  ])
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=${name === "video" ? "320x180" : "40x20"}:r=24`,
      ...(name === "video"
        ? ["-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p"]
        : ["-frames:v", "1"]),
      "-threads",
      "1",
      join(dir, name + (name === "video" ? ".mp4" : ".png")),
    ]);
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});
it.each([
  [
    {
      width: "25%",
      horizontal_align: "right",
      vertical_align: "bottom",
      horizontal_margin: "2%",
      vertical_margin: "2%",
    },
    { width: 80, height: 40, x: 234, y: 136, opacity: 1 },
  ],
  [{ width: "80px" }, { width: 13, height: 7, x: 0, y: 0, opacity: 1 }],
  [{}, { width: 7, height: 3, x: 0, y: 0, opacity: 1 }],
  [
    {
      height: "20%",
      horizontal_align: "center",
      vertical_align: "middle",
      horizontal_margin: "-10%",
      vertical_margin: "10%",
      opacity: "50%",
    },
    { width: 72, height: 36, x: 92, y: 90, opacity: 0.5 },
  ],
])(
  "converts reference pixels/percentages and signed margins into concrete geometry",
  async (settings, want) => {
    const { overlayGeometry } = await import(
      "../packages/media/processing/overlays.js"
    );
    expect(
      overlayGeometry(
        settings as any,
        { width: 320, height: 180 },
        { width: 40, height: 20 },
      ),
    ).toEqual(want);
  },
);
it("rejects oversized/APNG/non-raster input before decoder allocation", async () => {
  const { inspectOverlayImage } = await import(
      "../packages/media/processing/overlays.js"
    ),
    png = await readFile(join(dir, "red.png"));
  expect(inspectOverlayImage(png)).toEqual({
    width: 40,
    height: 20,
    format: "png",
  });
  const huge = Buffer.from(png);
  huge.writeUInt32BE(5000, 16);
  expect(() => inspectOverlayImage(huge)).toThrow();
  expect(() =>
    inspectOverlayImage(
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    ),
  ).toThrow();
  const apng = Buffer.from(png);
  apng.write("acTL", 37);
  expect(() => inspectOverlayImage(apng)).toThrow();
});
async function rgb(path: string, x: number, y: number) {
  const { execFile } = await import("node:child_process"),
    { promisify } = await import("node:util");
  const { stdout } = await promisify(execFile)(
    config.ffmpeg,
    [
      "-v",
      "error",
      "-i",
      path,
      "-vf",
      `format=rgb24,crop=1:1:${x}:${y}`,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer" },
  );
  return [...stdout];
}
it("burns opacity into real frames and preserves ordered overlays", async () => {
  const { prepareOverlaySource } = await import(
      "../packages/media/processing/overlays.js"
    ),
    output = join(dir, "opacity.mp4");
  await prepareOverlaySource(join(dir, "video.mp4"), output, [
    { path: join(dir, "red.png"), settings: { width: "25%", opacity: "50%" } },
  ]);
  const pixel = await rgb(output, 20, 20);
  expect(pixel[0]).toBeGreaterThan(95);
  expect(pixel[0]).toBeLessThan(165);
  expect(pixel[2]).toBeGreaterThan(95);
  expect(pixel[2]).toBeLessThan(165);
  const layered = join(dir, "layers.mp4");
  await prepareOverlaySource(join(dir, "video.mp4"), layered, [
    { path: join(dir, "red.png"), settings: { width: "25%" } },
    { path: join(dir, "green.png"), settings: { width: "25%" } },
  ]);
  const p = await rgb(layered, 20, 20);
  expect(p[1]).toBeGreaterThan(180);
  expect(p[0]).toBeLessThan(70);
  expect((await rgb(layered, 200, 100))[2]).toBeGreaterThan(180);
});
it("preserves PNG alpha through real composition and reference scaling in portrait video", async () => {
  const { prepareOverlaySource, overlayGeometry, inspectOverlayImage } =
      await import("../packages/media/processing/overlays.js"),
    alpha = join(dir, "alpha.png"),
    output = join(dir, "alpha.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=red@0.5:s=40x20,format=rgba",
    "-frames:v",
    "1",
    "-threads",
    "1",
    alpha,
  ]);
  await prepareOverlaySource(join(dir, "video.mp4"), output, [
    { path: alpha, settings: { width: "25%" } },
  ]);
  const p = await rgb(output, 20, 20);
  expect(p[0]).toBeGreaterThan(95);
  expect(p[0]).toBeLessThan(165);
  expect(p[2]).toBeGreaterThan(95);
  expect(p[2]).toBeLessThan(165);
  expect(
    overlayGeometry(
      { width: "80px", horizontal_align: "right", vertical_align: "bottom" },
      { width: 180, height: 320 },
      { width: 40, height: 20 },
    ),
  ).toEqual({ width: 13, height: 7, x: 167, y: 313, opacity: 1 });
  const jpeg = join(dir, "raster.jpg");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-i",
    join(dir, "red.png"),
    "-frames:v",
    "1",
    "-threads",
    "1",
    jpeg,
  ]);
  expect(inspectOverlayImage(await readFile(jpeg))).toEqual({
    width: 40,
    height: 20,
    format: "jpeg",
  });
});
it("rejects audio-only sources instead of silently discarding the requested image", async () => {
  const { prepareOverlaySource } = await import(
      "../packages/media/processing/overlays.js"
    ),
    audio = join(dir, "audio.wav");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "1",
    audio,
  ]);
  await expect(
    prepareOverlaySource(audio, join(dir, "invalid-audio.mp4"), [
      { path: join(dir, "red.png"), settings: {} },
    ]),
  ).rejects.toThrow(/overlay/);
});
it.each([
  "concatenated JPEG",
  "redefined JPEG dimensions",
  "JPEG trailing payload",
  "duplicate PNG header",
])("validates the entire single raster before decoding: %s", async (mode) => {
  const { inspectOverlayImage } = await import(
      "../packages/media/processing/overlays.js"
    ),
    png = await readFile(join(dir, "red.png"));
  let bytes: Buffer;
  if (mode === "duplicate PNG header")
    bytes = Buffer.concat([
      png.subarray(0, 33),
      png.subarray(8, 33),
      png.subarray(33),
    ]);
  else {
    const path = join(dir, "structural.jpg");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-i",
      join(dir, "red.png"),
      "-frames:v",
      "1",
      "-threads",
      "1",
      path,
    ]);
    const jpeg = await readFile(path),
      sof = jpeg.indexOf(Buffer.from([255, 192]));
    expect(sof).toBeGreaterThan(0);
    const large = Buffer.from(jpeg);
    large.writeUInt16BE(5000, sof + 7);
    if (mode === "concatenated JPEG") bytes = Buffer.concat([jpeg, large]);
    else if (mode === "JPEG trailing payload")
      bytes = Buffer.concat([
        jpeg,
        Buffer.from("unexpected"),
        Buffer.from([255, 217]),
      ]);
    else {
      const headerLength = large.readUInt16BE(sof + 2) + 2;
      bytes = Buffer.concat([
        jpeg.subarray(0, sof + headerLength),
        large.subarray(sof, sof + headerLength),
        jpeg.subarray(sof + headerLength),
      ]);
    }
  }
  expect(() => inspectOverlayImage(bytes)).toThrow();
});
