import { describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import {
  createPlaybackSigner,
  rewritePlaylist,
  parseRange,
} from "../packages/core/assets/playback.js";
describe("private playback", () => {
  it("rejects tampered, expired and wrong-audience grants", async () => {
    const signer = createPlaybackSigner("test-secret-".repeat(8));
    const claims = {
      assetId: "a",
      tenantId: "t",
      playbackId: "p",
      generation: 1,
    };
    const token = await signer.sign(claims, 60);
    expect(await signer.verify(token)).toMatchObject(claims);
    await expect(signer.verify(token.slice(0, -4) + "xxxx")).rejects.toThrow();
    await expect(
      signer.verify(await signer.sign(claims, -1)),
    ).rejects.toThrow();
    await expect(
      createPlaybackSigner("another-secret".repeat(8)).verify(token),
    ).rejects.toThrow();
    const wrongAudience = await new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256" })
      .setAudience("images")
      .setExpirationTime("1m")
      .sign(new TextEncoder().encode("test-secret-".repeat(8)));
    await expect(signer.verify(wrongAudience)).rejects.toThrow();
  });
  it("authorizes child playlists, init files and media references individually", () => {
    const files = ["720/index.m3u8", "720/init.mp4", "720/seg-00001.m4s"];
    const playlist =
      '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\nseg-00001.m4s\n';
    const out = rewritePlaylist(
      playlist,
      "720/index.m3u8",
      files,
      (x) => "/media/" + x + "?token=grant",
    );
    expect(out).toContain('URI="/media/720/init.mp4?token=grant"');
    expect(out).toContain("/media/720/seg-00001.m4s?token=grant");
    expect(() =>
      rewritePlaylist("../secret\n", "720/index.m3u8", files, (x) => x),
    ).toThrow();
    expect(() =>
      rewritePlaylist(
        "https://evil.test/a\n",
        "720/index.m3u8",
        files,
        (x) => x,
      ),
    ).toThrow();
  });
  it("supports byte ranges and rejects out-of-bounds or multi ranges", () => {
    expect(parseRange("bytes=2-5", 10)).toEqual({
      start: 2,
      end: 5,
      length: 4,
    });
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9, length: 3 });
    expect(() => parseRange("bytes=20-", 10)).toThrow();
    expect(() => parseRange("bytes=1-2,4-5", 10)).toThrow();
  });
});
