import { describe, it, expect } from "vitest";
import {
  parsePlaybackModifiers,
  modifyMasterPlaylist,
} from "../packages/core/assets/playback-modifiers.js";

const master =
  '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",URI="text/captions.m3u8"\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",SUBTITLES="subs"\n720/index.m3u8\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=640x360,SUBTITLES="subs"\n360/index.m3u8\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,SUBTITLES="subs"\n1080/index.m3u8\n';
const uris = (s: string) =>
  s.split("\n").filter((x) => x && !x.startsWith("#"));
describe("HLS playback modifiers", () => {
  it.each([
    [{}, ["720/index.m3u8", "360/index.m3u8", "1080/index.m3u8"]],
    [{ max_resolution: "720p" }, ["720/index.m3u8", "360/index.m3u8"]],
    [{ min_resolution: "540p" }, ["720/index.m3u8", "1080/index.m3u8"]],
    [{ min_resolution: "540p", max_resolution: "720p" }, ["720/index.m3u8"]],
    [
      { rendition_order: "desc" },
      ["1080/index.m3u8", "720/index.m3u8", "360/index.m3u8"],
    ],
    [{ max_resolution: "270p" }, ["360/index.m3u8"]],
    [{ min_resolution: "2160p" }, ["1080/index.m3u8"]],
    [{ min_resolution: "480p", max_resolution: "540p" }, ["360/index.m3u8"]],
  ])("selects playable entries for %j", (input, expected) => {
    const out = modifyMasterPlaylist(master, parsePlaybackModifiers(input));
    expect(uris(out)).toEqual(expected);
    expect(out).toContain("#EXT-X-VERSION:7");
    expect(out).toContain('GROUP-ID="subs",URI="text/captions.m3u8"');
    expect((out.match(/#EXT-X-STREAM-INF:/g) ?? []).length).toBe(
      expected.length,
    );
  });
  it("uses the shorter dimension for portrait and nonstandard video", () => {
    const text =
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=360x640\np360/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=576x1024\np576/index.m3u8\n";
    expect(
      uris(modifyMasterPlaylist(text, { max_resolution: "540p" })),
    ).toEqual(["p360/index.m3u8"]);
    expect(
      uris(modifyMasterPlaylist(text, { min_resolution: "540p" })),
    ).toEqual(["p576/index.m3u8"]);
  });
  it("keeps audio-only entries and codec commas, sorts equal resolution by bandwidth", () => {
    const audio =
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"\naudio/index.m3u8\n';
    expect(
      modifyMasterPlaylist(audio, {
        min_resolution: "2160p",
        rendition_order: "desc",
      }),
    ).toBe(audio);
    const text =
      master +
      "#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\n720b/index.m3u8\n";
    const out = modifyMasterPlaylist(text, { rendition_order: "desc" });
    expect(uris(out)).toEqual([
      "1080/index.m3u8",
      "720b/index.m3u8",
      "720/index.m3u8",
      "360/index.m3u8",
    ]);
    expect(out).toContain('CODECS="avc1.64001f,mp4a.40.2",SUBTITLES="subs"');
  });
  it.each([null, false, 720, "", "720", "721p", ["720p"], {}])(
    "rejects malformed resolution %j",
    (value) => {
      expect(() => parsePlaybackModifiers({ max_resolution: value })).toThrow();
      expect(() => parsePlaybackModifiers({ min_resolution: value })).toThrow();
    },
  );
  it("rejects reversed bounds and unsupported order, and ignores unrelated claims", () => {
    expect(() =>
      parsePlaybackModifiers({
        min_resolution: "1080p",
        max_resolution: "720p",
      }),
    ).toThrow();
    for (const value of ["asc", false, null, [], {}])
      expect(() =>
        parsePlaybackModifiers({ rendition_order: value }),
      ).toThrow();
    expect(
      parsePlaybackModifiers({ sub: "p", exp: 123, max_resolution: "720p" }),
    ).toEqual({ max_resolution: "720p" });
  });
});
