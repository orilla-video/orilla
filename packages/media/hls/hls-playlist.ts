import { SourceError, validateSourceUrl } from "../processing/ingest.js";
import { config } from "../../core/infrastructure/config.js";
export type ByteRange = { offset: number; length: number };
export type HlsKey = { url: string; iv?: string };
export type HlsResource = {
  url: string;
  range?: ByteRange;
  key?: HlsKey;
  sequence: bigint;
  discontinuity?: boolean;
};
export type HlsMedia = {
  kind: "media";
  segments: Array<HlsResource & { map?: HlsResource }>;
  duration: number;
};
export type HlsMaster = {
  kind: "master";
  variants: Array<{
    url: string;
    area: number;
    bandwidth: number;
    audio?: string;
  }>;
  audio: Array<{ group: string; url?: string; rank: number }>;
};
export const unsupported = () => new SourceError("SOURCE_HLS_UNSUPPORTED");
function attributes(value: string) {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < value.length) {
    const key = /^[A-Z0-9-]+/.exec(value.slice(at))?.[0];
    if (!key || Object.hasOwn(out, key) || value[at + key.length] !== "=")
      throw unsupported();
    at += key.length + 1;
    let text: string;
    if (value[at] === '"') {
      const end = value.indexOf('"', ++at);
      if (end < 0) throw unsupported();
      text = value.slice(at, end);
      at = end + 1;
    } else {
      let end = value.indexOf(",", at);
      if (end < 0) end = value.length;
      text = value.slice(at, end);
      at = end;
    }
    if (!text) throw unsupported();
    out[key] = text;
    if (at < value.length && value[at++] !== ",") throw unsupported();
    if (at === value.length && value.endsWith(",")) throw unsupported();
  }
  return out;
}
function integer(value: string | undefined) {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw unsupported();
  return Number(value);
}
function reference(value: string, base: string) {
  if (!value || /[\u0000-\u0020\u007f]/.test(value) || value.includes("{$"))
    throw unsupported();
  let target: URL;
  try {
    target = new URL(value, base);
  } catch {
    throw unsupported();
  }
  return validateSourceUrl(target.href).href;
}
function byteRange(
  value: string | undefined,
  url: string,
  previous?: { url: string; range?: ByteRange },
): ByteRange | undefined {
  if (value === undefined) return;
  const m = /^(\d+)(?:@(\d+))?$/.exec(value);
  if (!m) throw unsupported();
  const length = integer(m[1]);
  const offset =
    m[2] === undefined
      ? previous?.url === url && previous.range
        ? previous.range.offset + previous.range.length
        : NaN
      : integer(m[2]);
  if (
    length < 1 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(offset + length)
  )
    throw unsupported();
  return { offset, length };
}
/** Parse selected finite RFC8216 topology; never pass source text to a decoder. */
export function parseHls(text: string, base: string): HlsMaster | HlsMedia {
  if (
    Buffer.byteLength(text) > 1024 ** 2 ||
    (!text.startsWith("#EXTM3U\n") && !text.startsWith("#EXTM3U\r\n")) ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\uFFFD]/.test(text)
  )
    throw unsupported();
  const lines = text.split(/\r?\n/);
  if (lines.length > 20000) throw unsupported();
  const variants: HlsMaster["variants"] = [],
    audio: HlsMaster["audio"] = [],
    segments: HlsMedia["segments"] = [];
  let pendingVariant: Record<string, string> | undefined,
    pendingDuration: number | undefined,
    pendingRange: string | undefined,
    key: HlsKey | undefined,
    map: HlsResource | undefined,
    sequence = 0n,
    duration = 0,
    end = false,
    target = false,
    sequenceSeen = false,
    mediaTag = false,
    discontinuity = false;
  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (!line) continue;
    if (end) throw unsupported();
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      if (pendingVariant || pendingDuration !== undefined) throw unsupported();
      pendingVariant = attributes(line.slice(18));
      continue;
    }
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const a = attributes(line.slice(13));
      if (a.TYPE === "AUDIO") {
        if (!a["GROUP-ID"]) throw unsupported();
        audio.push({
          group: a["GROUP-ID"],
          url: a.URI ? reference(a.URI, base) : undefined,
          rank: a.DEFAULT === "YES" ? 2 : a.AUTOSELECT === "YES" ? 1 : 0,
        });
      }
      continue;
    }
    if (
      line.startsWith("#EXT-X-DEFINE:") ||
      /^#EXT-X-(PART|PRELOAD-HINT|SKIP|RENDITION-REPORT|I-FRAMES-ONLY|GAP)(:|$)/.test(
        line,
      )
    )
      throw unsupported();
    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      if (target || integer(line.slice(22)) < 1) throw unsupported();
      target = true;
      mediaTag = true;
      continue;
    }
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const v = line.slice(22);
      if (sequenceSeen || segments.length || !/^\d{1,20}$/.test(v))
        throw unsupported();
      sequence = BigInt(v);
      if (sequence > 18446744073709551615n) throw unsupported();
      sequenceSeen = true;
      mediaTag = true;
      continue;
    }
    if (line === "#EXT-X-DISCONTINUITY") {
      discontinuity = true;
      mediaTag = true;
      continue;
    }
    if (line.startsWith("#EXT-X-KEY:")) {
      const a = attributes(line.slice(11));
      mediaTag = true;
      if (a.METHOD === "NONE") {
        if (a.URI || a.IV) throw unsupported();
        key = undefined;
        continue;
      }
      if (
        a.METHOD !== "AES-128" ||
        (a.KEYFORMAT && a.KEYFORMAT !== "identity") ||
        !a.URI ||
        (a.IV && !/^0x[0-9a-fA-F]{1,32}$/.test(a.IV))
      )
        throw unsupported();
      key = {
        url: reference(a.URI, base),
        iv: a.IV?.slice(2).padStart(32, "0"),
      };
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const a = attributes(line.slice(11));
      if (!a.URI || (key && !key.iv)) throw unsupported();
      const url = reference(a.URI, base),
        next = { url, range: byteRange(a.BYTERANGE, url, map), key, sequence };
      if (
        map?.url !== next.url ||
        map.key !== next.key ||
        map.range?.offset !== next.range?.offset ||
        map.range?.length !== next.range?.length
      )
        map = next;
      mediaTag = true;
      continue;
    }
    if (line.startsWith("#EXT-X-BYTERANGE:")) {
      if (pendingRange !== undefined) throw unsupported();
      pendingRange = line.slice(17);
      mediaTag = true;
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      if (pendingDuration !== undefined) throw unsupported();
      const value = line.slice(8).split(",")[0];
      if (
        !/^\d+(?:\.\d+)?$/.test(value) ||
        !Number.isFinite(+value) ||
        +value <= 0
      )
        throw unsupported();
      pendingDuration = +value;
      mediaTag = true;
      continue;
    }
    if (line === "#EXT-X-ENDLIST") {
      end = true;
      mediaTag = true;
      continue;
    }
    if (line.startsWith("#")) continue;
    const url = reference(line, base);
    if (pendingVariant) {
      const a = pendingVariant;
      const resolution = a.RESOLUTION?.match(/^(\d+)x(\d+)$/);
      if (a.RESOLUTION && !resolution) throw unsupported();
      const area = resolution
        ? integer(resolution[1]) * integer(resolution[2])
        : 0;
      if (!Number.isSafeInteger(area)) throw unsupported();
      const bandwidth = integer(a.BANDWIDTH);
      if (bandwidth < 1) throw unsupported();
      variants.push({ url, area, bandwidth, audio: a.AUDIO });
      pendingVariant = undefined;
    } else {
      if (
        pendingDuration === undefined ||
        segments.length >= 10000 ||
        sequence > 18446744073709551615n
      )
        throw unsupported();
      duration += pendingDuration;
      if (duration > config.maxDuration) throw unsupported();
      segments.push({
        url,
        range: byteRange(pendingRange, url, segments.at(-1)),
        key,
        sequence,
        discontinuity,
        map,
      });
      sequence++;
      discontinuity = false;
      pendingDuration = undefined;
      pendingRange = undefined;
    }
  }
  if (
    pendingVariant ||
    pendingDuration !== undefined ||
    pendingRange !== undefined
  )
    throw unsupported();
  if (variants.length) {
    if (mediaTag || segments.length) throw unsupported();
    return { kind: "master", variants, audio };
  }
  if (!end || !target || !segments.length || audio.length) throw unsupported();
  return { kind: "media", segments, duration };
}
