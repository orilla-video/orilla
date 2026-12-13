import { it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config } from "../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
import { encodeLegacyMP4 } from "../packages/media/processing/legacy-mp4.js";
it("capped1080 encodes real4K at1080 while portrait/small standard geometries are not enlarged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "legacy-profile-"));
  try {
    for (const [name, width, height, mode] of [
      ["four-k", 3840, 2160, "capped-1080p"],
      ["portrait", 360, 640, "standard"],
      ["small", 160, 90, "standard"],
    ] as const) {
      const path = join(dir, name + ".mp4");
      await runMediaProcess(config.ffmpeg, [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=${width}x${height}:rate=24`,
        "-t",
        "0.12",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-threads",
        "1",
        path,
      ]);
      const files = await encodeLegacyMP4(path, dir, mode, [
        { name: "source", width, height, bandwidth: 18000000, frameRate: 24 },
      ]);
      expect(files.map((f) => f.name)).toEqual(
        name === "four-k"
          ? ["capped-1080p.mp4"]
          : name === "small"
            ? ["low.mp4"]
            : ["low.mp4", "medium.mp4", "high.mp4"],
      );
      for (const file of files) {
        const probe = JSON.parse(
          await runMediaProcess(config.ffprobe, [
            "-v",
            "error",
            "-show_streams",
            "-of",
            "json",
            join(dir, file.name),
          ]),
        );
        expect(probe.streams[0].width).toBe(file.width);
        expect(probe.streams[0].height).toBe(file.height);
        expect(file.width!).toBeLessThanOrEqual(
          name === "four-k" ? 1920 : width,
        );
        expect(file.height!).toBeLessThanOrEqual(
          name === "four-k" ? 1080 : height,
        );
        expect(Number(file.filesize)).toBeGreaterThan(0);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
