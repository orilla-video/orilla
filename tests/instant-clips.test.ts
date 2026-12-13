import { it, expect } from "vitest";
const media =
  '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6.000,\nsegment-0.m4s\n#EXTINF:6.000,\nsegment-1.m4s\n#EXTINF:6.500,\nsegment-2.m4s\n#EXT-X-ENDLIST\n';
it("parses decimal public/signed bounds and resolves an outward segment window", async () => {
  const { parseClipParameters, resolveClipWindow, clipMediaPlaylist } =
    await import("../packages/core/assets/instant-clips.js");
  const params = parseClipParameters({
    asset_start_time: "6.2",
    asset_end_time: 11.9,
  });
  expect(params).toEqual({ asset_start_time: 6.2, asset_end_time: 11.9 });
  const window = resolveClipWindow(media, params, 18.5);
  expect(window).toEqual({ start: 6, end: 12 });
  const clipped = clipMediaPlaylist(media, window);
  expect(clipped.text).toContain("#EXT-X-MEDIA-SEQUENCE:1");
  expect(clipped.text).not.toContain("segment-0");
  expect(clipped.text).not.toContain("segment-2");
  expect([...clipped.resources]).toEqual(["init.mp4", "segment-1.m4s"]);
  expect(
    resolveClipWindow(
      media,
      { asset_start_time: 0, asset_end_time: 100 },
      18.5,
    ),
  ).toEqual({ start: 0, end: 18.5 });
  expect(resolveClipWindow(media, { asset_start_time: 17 }, 18.5)).toEqual({
    start: 12,
    end: 18.5,
  });
  expect(resolveClipWindow(media, { asset_end_time: 6 }, 18.5)).toEqual({
    start: 0,
    end: 6,
  });
});
it.each([
  null,
  true,
  [],
  {},
  "",
  -1,
  NaN,
  Infinity,
  "-1",
  "1e2",
  " 1",
  "1.0x",
  7201,
])("rejects malformed clip bounds %j", async (value) => {
  const { parseClipParameters } = await import(
    "../packages/core/assets/instant-clips.js"
  );
  expect(() => parseClipParameters({ asset_start_time: value })).toThrow();
  expect(() => parseClipParameters({ asset_end_time: value })).toThrow();
});
it("rejects empty/reversed/outside windows and mismatched auxiliary timing", async () => {
  const { parseClipParameters, resolveClipWindow, clipMediaPlaylist } =
    await import("../packages/core/assets/instant-clips.js");
  for (const p of [
    { asset_start_time: 5, asset_end_time: 5 },
    { asset_start_time: 7, asset_end_time: 2 },
    { asset_end_time: 0 },
  ])
    expect(() => parseClipParameters(p)).toThrow();
  expect(() =>
    resolveClipWindow(media, { asset_start_time: 18.5 }, 18.5),
  ).toThrow();
  const audio = media.replaceAll("6.000", "6.016").replace("6.500", "6.468");
  expect(clipMediaPlaylist(audio, { start: 6, end: 12 }).text).toContain(
    "segment-1.m4s",
  );
  expect(() =>
    clipMediaPlaylist(media.replaceAll("6.000", "4.000"), {
      start: 6,
      end: 12,
    }),
  ).toThrow();
});
it("clips/rebases overlapping WebVTT cues preserving identifiers, settings and styles without leaking excluded text", async () => {
  const { clipWebVtt } = await import(
    "../packages/core/assets/instant-clips.js"
  );
  const text =
    "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\nSTYLE\n::cue { color: yellow; }\n\nprivate\n00:00:00.000 --> 00:00:05.000\nOutside secret\n\nstraddle\n00:00:05.000 --> 00:00:08.000 align:start\nOverlap\n\ninside\n00:00:09.000 --> 00:00:14.000\nInside\n";
  const out = clipWebVtt(text, { start: 6, end: 12 });
  expect(out).not.toContain("Outside secret");
  expect(out).toContain("MPEGTS:540000");
  expect(out).toContain("00:00:00.000 --> 00:00:02.000 align:start");
  expect(out).toContain("00:00:03.000 --> 00:00:06.000");
  expect(out).toContain("straddle");
  expect(out).toContain("STYLE");
});
it("SDK public URLs keep numeric bounds and storyboard options while signed URLs reject query modifiers", async () => {
  const { Orilla } = await import("../packages/sdk/src/index.js");
  const sdk = new Orilla({
      baseURL: "https://orilla.example",
      tokenId: "id",
      tokenSecret: "secret",
    }),
    params = { assetStartTime: 6.2, assetEndTime: 11.9 };
  const hls = new URL(sdk.media.hlsURL("video", undefined, params));
  expect(hls.searchParams.get("asset_start_time")).toBe("6.2");
  expect(
    new URL(sdk.media.storyboardURL("video", undefined, params)).search,
  ).toBe(hls.search);
  expect(() => sdk.media.hlsURL("video", "token", params)).toThrow();
});

it("rebases karaoke timestamps inside trimmed cues and removes tags outside clipped cue bounds", async () => {
  const { clipWebVtt } = await import(
    "../packages/core/assets/instant-clips.js"
  );
  const out = clipWebVtt(
    "WEBVTT\n\ncue\n00:00:05.000 --> 00:00:14.000 align:start\n<v Ana><00:00:05.500>Before <00:00:06.000>edge <00:00:09.000><b>middle</b> <00:00:12.000>end <00:00:13.000>after &lt;00:00:09.000&gt;\n",
    { start: 6, end: 12 },
  );
  expect(out).toContain("00:00:00.000 --> 00:00:06.000 align:start");
  expect(out).toContain(
    "<v Ana>Before edge <00:00:03.000><b>middle</b> end after &lt;00:00:09.000&gt;",
  );
  expect(out).not.toContain("<00:00:05.500>");
  expect(out).not.toContain("<00:00:06.000>");
  expect(out).not.toContain("<00:00:12.000>");
  expect(out).not.toContain("<00:00:13.000>");
});
it("SDK public clip URLs roundtrip submicrosecond numbers as plain decimals", async () => {
  const { Orilla } = await import("../packages/sdk/src/index.js"),
    { parseClipParameters } = await import(
      "../packages/core/assets/instant-clips.js"
    );
  const sdk = new Orilla({
    baseURL: "https://orilla.example",
    tokenId: "id",
    tokenSecret: "secret",
  });
  for (const value of [1e-7, 1.23e-12, Number.MIN_VALUE])
    for (const url of [
      sdk.media.hlsURL("video", undefined, { assetStartTime: value }),
      sdk.media.embedURL("video", undefined, { assetStartTime: value }),
      sdk.media.storyboardURL("video", undefined, { assetStartTime: value }),
    ]) {
      const p = new URL(url).searchParams;
      expect(p.get("asset_start_time")).not.toMatch(/[eE]/);
      expect(parseClipParameters(Object.fromEntries(p))).toEqual({
        asset_start_time: value,
      });
    }
});

it("drops inline timestamps colliding with rounded cue edges while preserving text and strictly increasing interior tags", async () => {
  const { clipWebVtt } = await import(
    "../packages/core/assets/instant-clips.js"
  );
  const out = clipWebVtt(
    "WEBVTT\n\n00:00:05.000 --> 00:00:09.000\n<00:00:06.001>edge <00:00:06.002><b>inside</b> <00:00:07.999>end\n",
    { start: 6.0006, end: 7.99905 },
  );
  expect(out).toContain("00:00:00.000 --> 00:00:01.998");
  expect(out).toContain("edge <00:00:00.001><b>inside</b> end");
  expect(out).not.toContain("<00:00:00.000>");
  expect(out).not.toContain("<00:00:01.998>");
});

it("omits edge cues whose clipped interval collapses to zero after millisecond serialization", async () => {
  const { clipWebVtt } = await import(
    "../packages/core/assets/instant-clips.js"
  );
  const out = clipWebVtt(
    "WEBVTT\n\nrounded-away\n00:00:05.000 --> 00:00:06.001\nCollapsed edge\n\nvalid\n00:00:06.002 --> 00:00:07.000\nPreserved text\n",
    { start: 6.0006, end: 8 },
  );
  expect(out).not.toContain("Collapsed edge");
  expect(out).not.toContain("rounded-away");
  expect(out).toContain("00:00:00.001 --> 00:00:00.999");
  expect(out).toContain("Preserved text");
});
