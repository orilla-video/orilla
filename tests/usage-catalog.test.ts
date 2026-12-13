import { it, expect } from "vitest";

it("uses actual EXTINF durations and keeps initialization outside delivered seconds", async () => {
  const { deliveryPlaylist } = await import(
    "../packages/core/usage/usage-catalog.js"
  );
  expect(
    deliveryPlaylist(
      "assets/a/output/v180/index.m3u8",
      '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1.001,\nsegment-0.m4s\n#EXTINF:0.125,\nsegment-1.m4s\n#EXT-X-ENDLIST\n',
      "720p",
    ),
  ).toEqual([
    {
      objectKey: "assets/a/output/v180/segment-0.m4s",
      durationMs: 1001,
      tier: "720p",
    },
    {
      objectKey: "assets/a/output/v180/segment-1.m4s",
      durationMs: 125,
      tier: "720p",
    },
  ]);
});
it("does not infer duration from ranged playlists, remote URLs, traversal or missing metadata", async () => {
  const { deliveryPlaylist } = await import(
    "../packages/core/usage/usage-catalog.js"
  );
  for (const body of [
    "#EXTM3U\n#EXTINF:1,\nhttps://example.test/segment.m4s\n",
    "#EXTM3U\n#EXTINF:1,\n../segment.m4s\n",
    "#EXTM3U\n#EXT-X-BYTERANGE:20@0\n#EXTINF:1,\nsegment.m4s\n",
    "#EXTM3U\nsegment.m4s\n",
  ])
    expect(deliveryPlaylist("assets/a/index.m3u8", body, null)).toEqual([]);
});
it("classifies exact pixel boundaries and preserves unknown geometry", async () => {
  const { deliveryResolution } = await import(
    "../packages/core/usage/usage-catalog.js"
  );
  for (const [width, height, tier] of [
    [1280, 720, "720p"],
    [1920, 1080, "1080p"],
    [2048, 2048, "1440p"],
    [3840, 2160, "2160p"],
    [0, 0, "audio-only"],
    [null, 720, null],
  ] as const)
    expect(deliveryResolution(width, height)).toBe(tier);
});
