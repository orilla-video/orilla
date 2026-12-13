import { SignJWT, jwtVerify } from "jose";
import path from "node:path";
import type { ClipWindow } from "./instant-clips.js";
export interface PlaybackClaims {
  assetId: string;
  tenantId: string;
  playbackId: string;
  generation: number;
  clip?: ClipWindow;
}
export function createPlaybackSigner(secret: string) {
  const key = new TextEncoder().encode(secret);
  return {
    async sign(claims: PlaybackClaims, ttlSeconds: number) {
      return new SignJWT({ ...claims })
        .setProtectedHeader({ alg: "HS256" })
        .setAudience("media")
        .setIssuedAt()
        .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
        .sign(key);
    },
    async verify(
      token: string,
    ): Promise<PlaybackClaims & { expiresAt: string }> {
      const { payload } = await jwtVerify(token, key, {
        algorithms: ["HS256"],
        audience: "media",
        requiredClaims: ["exp"],
      });
      if (
        typeof payload.assetId !== "string" ||
        typeof payload.tenantId !== "string" ||
        typeof payload.playbackId !== "string" ||
        !Number.isInteger(payload.generation)
      )
        throw new Error("Invalid grant");
      const clip = payload.clip as ClipWindow | undefined;
      if (
        clip !== undefined &&
        (!clip ||
          typeof clip !== "object" ||
          !Number.isFinite(clip.start) ||
          !Number.isFinite(clip.end) ||
          clip.start < 0 ||
          clip.end <= clip.start)
      )
        throw new Error("Invalid clip grant");
      return {
        ...payload,
        expiresAt: new Date(Number(payload.exp) * 1000).toISOString(),
      } as unknown as PlaybackClaims & { expiresAt: string };
    },
  };
}
export function rewritePlaylist(
  content: string,
  filename: string,
  files: string[],
  url: (file: string) => string,
) {
  const rewrite = (ref: string) => {
    if (/^[a-z]+:|^\/|[?#\\]/i.test(ref))
      throw new Error("Invalid media reference");
    const resolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(filename), ref),
    );
    if (!files.includes(resolved) || resolved.startsWith("../"))
      throw new Error("Unknown media reference");
    return url(resolved);
  };
  return content
    .split("\n")
    .map((line) =>
      line.startsWith("#")
        ? line.replace(/URI="([^"]+)"/g, (_, ref) => `URI="${rewrite(ref)}"`)
        : line.trim()
          ? rewrite(line.trim())
          : line,
    )
    .join("\n");
}
export function parseRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || size <= 0)
    throw new Error("Invalid range");
  let start: number, end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (suffix <= 0) throw new Error("Invalid suffix");
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start >= size ||
    start > end
  )
    throw new Error("Invalid range");
  return { start, end, length: end - start + 1 };
}
