import { expect, it } from "vitest";
import { parseHls, type HlsMedia } from "../packages/media/hls/hls-playlist.js";
const base = "https://media.example/path/playlist.m3u8";
const list = (body: string) =>
  `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:1\n${body}#EXT-X-ENDLIST\n`;
const media = (body: string) =>
  parseHls(list(body), base) as HlsMedia & {
    segments: Array<{
      url: string;
      map?: {
        url: string;
        range?: { length: number; offset: number };
        key?: { url: string; iv?: string };
      };
    }>;
  };
it("associates each initialization section with only its following segments", () => {
  const value = media(
    '#EXT-X-MAP:URI="one.mp4"\n#EXTINF:1,\na.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="two.mp4"\n#EXTINF:1,\nb.m4s\n#EXTINF:1,\nc.m4s\n',
  );
  expect(value.segments.map((s) => s.map?.url)).toEqual([
    "https://media.example/path/one.mp4",
    "https://media.example/path/two.mp4",
    "https://media.example/path/two.mp4",
  ]);
  expect(value.segments[1].map).toBe(value.segments[2].map);
});
it("does not apply a later first MAP to an earlier segment", () => {
  const value = media(
    '#EXTINF:1,\na.ts\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nb.m4s\n',
  );
  expect(value.segments[0].map).toBeUndefined();
  expect(value.segments[1].map?.url).toBe(
    "https://media.example/path/init.mp4",
  );
});
it("keeps independent byte ranges on changed initialization sections", () => {
  const value = media(
    '#EXT-X-MAP:URI="file.bin",BYTERANGE="20@0"\n#EXTINF:1,\na.m4s\n#EXT-X-MAP:URI="file.bin",BYTERANGE="30@100"\n#EXTINF:1,\nb.m4s\n',
  );
  expect(value.segments.map((s) => s.map?.range)).toEqual([
    { length: 20, offset: 0 },
    { length: 30, offset: 100 },
  ]);
});
it("snapshots MAP encryption separately from later segment keys or NONE", () => {
  const value = media(
    '#EXT-X-KEY:METHOD=AES-128,URI="one.key",IV=0x1\n#EXT-X-MAP:URI="one.mp4"\n#EXTINF:1,\na.m4s\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:1,\nb.m4s\n#EXT-X-MAP:URI="two.mp4"\n#EXTINF:1,\nc.m4s\n',
  );
  expect(value.segments[0].map?.key).toEqual({
    url: "https://media.example/path/one.key",
    iv: "00000000000000000000000000000001",
  });
  expect(value.segments[1].map).toBe(value.segments[0].map);
  expect(value.segments[1].key).toBeUndefined();
  expect(value.segments[2].map?.key).toBeUndefined();
});
it("reuses a repeated MAP in one key scope but retains a fresh key declaration identity", () => {
  const value = media(
    '#EXT-X-KEY:METHOD=AES-128,URI="same.key",IV=0x1\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\na.m4s\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nb.m4s\n#EXT-X-KEY:METHOD=AES-128,URI="same.key",IV=0x1\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nc.m4s\n',
  );
  expect(value.segments[0].map).toBeDefined();
  expect(value.segments[0].map).toBe(value.segments[1].map);
  expect(value.segments[1].map).not.toBe(value.segments[2].map);
  expect(value.segments[1].map?.key).not.toBe(value.segments[2].map?.key);
});
it("rejects a changed encrypted MAP without an explicit IV", () => {
  expect(() =>
    media(
      '#EXT-X-MAP:URI="one.mp4"\n#EXTINF:1,\na.m4s\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXT-X-MAP:URI="two.mp4"\n#EXTINF:1,\nb.m4s\n',
    ),
  ).toThrow();
});
it("validates a later MAP URL even before any media download", () => {
  expect(() =>
    media(
      '#EXT-X-MAP:URI="one.mp4"\n#EXTINF:1,\na.m4s\n#EXT-X-MAP:URI="http://127.0.0.1/private"\n#EXTINF:1,\nb.m4s\n',
    ),
  ).toThrow();
});
