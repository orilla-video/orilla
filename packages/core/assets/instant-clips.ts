export interface ClipParameters {
  asset_start_time?: number;
  asset_end_time?: number;
}
export interface ClipWindow {
  start: number;
  end: number;
}
export const clipParameterKeys = [
  "asset_start_time",
  "asset_end_time",
] as const;
export const hasClip = (value: ClipParameters) =>
  clipParameterKeys.some((k) => value[k] !== undefined);
export function parseClipParameters(
  input: Record<string, unknown>,
): ClipParameters {
  const out: ClipParameters = {};
  for (const key of clipParameterKeys) {
    const raw = input[key];
    if (raw === undefined) continue;
    if (
      typeof raw !== "number" &&
      (typeof raw !== "string" || !/^\d+(?:\.\d+)?$/.test(raw))
    )
      throw new TypeError("Invalid clip bound.");
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 7200)
      throw new TypeError("Invalid clip bound.");
    out[key] = n;
  }
  if (
    out.asset_end_time !== undefined &&
    out.asset_end_time <= (out.asset_start_time ?? 0)
  )
    throw new TypeError("Invalid clip interval.");
  return out;
}
function playlist(text: string) {
  const lines = text.split(/\r?\n/),
    header: string[] = [],
    entries: Array<{
      start: number;
      end: number;
      lines: string[];
      uri: string;
    }> = [];
  let at = 0,
    block: string[] | undefined,
    duration: number | undefined;
  if (!lines.includes("#EXT-X-ENDLIST"))
    throw new TypeError("Finite media playlist required.");
  for (const line of lines) {
    if (line.startsWith("#EXTINF:")) {
      if (block) throw new TypeError("Invalid clip playlist.");
      duration = Number(line.slice(8).split(",")[0]);
      if (!Number.isFinite(duration) || duration <= 0)
        throw new TypeError("Invalid clip duration.");
      block = [line];
      continue;
    }
    if (block) {
      block.push(line);
      if (line && !line.startsWith("#")) {
        entries.push({
          start: at,
          end: at + duration!,
          lines: block,
          uri: line.trim(),
        });
        at += duration!;
        block = undefined;
      }
      continue;
    }
    if (!entries.length && line && line !== "#EXT-X-ENDLIST") header.push(line);
  }
  if (block || !entries.length) throw new TypeError("Invalid clip playlist.");
  return { header, entries };
}
export function resolveClipWindow(
  text: string,
  params: ClipParameters,
  duration: number,
): ClipWindow {
  const start = params.asset_start_time ?? 0,
    end = Math.min(params.asset_end_time ?? duration, duration);
  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    start < 0 ||
    start >= duration ||
    end <= start
  )
    throw new TypeError("Clip outside asset.");
  const entries = playlist(text).entries.filter(
    (e) => e.end > start + 1e-8 && e.start < end - 1e-8,
  );
  if (!entries.length) throw new TypeError("Clip outside playlist.");
  return { start: entries[0].start, end: entries.at(-1)!.end };
}
export function clipMediaPlaylist(text: string, window: ClipWindow) {
  const { header, entries } = playlist(text),
    bounds = [...entries.map((e) => e.start), entries.at(-1)!.end];
  const nearest = (value: number, max: number) => {
    let index = 0;
    for (let i = 1; i < max; i++)
      if (Math.abs(bounds[i] - value) < Math.abs(bounds[index] - value))
        index = i;
    if (Math.abs(bounds[index] - value) > 0.25)
      throw new TypeError("Clip tracks cannot align.");
    return index;
  };
  const first = nearest(window.start, entries.length),
    last = nearest(window.end, bounds.length);
  if (last <= first) throw new TypeError("Empty clip playlist.");
  const sequence = header.find((x) => x.startsWith("#EXT-X-MEDIA-SEQUENCE:"));
  const value = Number(sequence?.slice(22) ?? 0);
  if (!Number.isSafeInteger(value) || value < 0)
    throw new TypeError("Invalid clip sequence.");
  const prefix = header.filter(
    (x) =>
      !x.startsWith("#EXT-X-MEDIA-SEQUENCE:") && !x.startsWith("#EXT-X-START:"),
  );
  prefix.push("#EXT-X-MEDIA-SEQUENCE:" + (value + first));
  const chosen = entries.slice(first, last),
    resources = new Set<string>();
  for (const h of prefix)
    for (const m of h.matchAll(/URI="([^"]+)"/g)) resources.add(m[1]);
  for (const entry of chosen) resources.add(entry.uri);
  return {
    text: [
      ...prefix,
      ...chosen.flatMap((e) => e.lines),
      "#EXT-X-ENDLIST",
      "",
    ].join("\n"),
    resources,
  };
}
const time = (value: string) => {
  const m = /^(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})$/.exec(value);
  if (!m) throw new TypeError("Invalid WebVTT time.");
  return (
    Number(m[1] ?? 0) * 3600 +
    Number(m[2]) * 60 +
    Number(m[3]) +
    Number(m[4]) / 1000
  );
};
const stamp = (value: number) => {
  const ms = Math.round(value * 1000);
  return `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor(ms / 60000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
};
export function clipWebVtt(text: string, window: ClipWindow) {
  const output: string[] = [];
  for (const block of text
    .replaceAll("\r", "")
    .trimEnd()
    .split(/\n[ \t]*\n/)
    .slice(1)) {
    if (/^(STYLE|REGION)(\n|$)/.test(block)) {
      output.push(block);
      continue;
    }
    if (/^NOTE([ \t\n]|$)/.test(block)) continue;
    const lines = block.split("\n"),
      index = lines[0].includes("-->") ? 0 : 1,
      match = /^(\S+)[ \t]+-->[ \t]+(\S+)(.*)$/.exec(lines[index] ?? "");
    if (!match) throw new TypeError("Invalid WebVTT cue.");
    const start = Math.max(window.start, time(match[1])),
      end = Math.min(window.end, time(match[2]));
    if (
      end <= start ||
      Math.round((end - window.start) * 1000) <=
        Math.round((start - window.start) * 1000)
    )
      continue;
    lines[index] =
      `${stamp(start - window.start)} --> ${stamp(end - window.start)}${match[3]}`;
    let previousTag = Math.round((start - window.start) * 1000);
    const cueEnd = Math.round((end - window.start) * 1000);
    for (let i = index + 1; i < lines.length; i++)
      lines[i] = lines[i].replace(
        /<((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})>/g,
        (_, raw: string) => {
          const at = time(raw),
            ms = Math.round((at - window.start) * 1000);
          if (at <= start || at >= end || ms <= previousTag || ms >= cueEnd)
            return "";
          previousTag = ms;
          return `<${stamp(ms / 1000)}>`;
        },
      );
    output.push(lines.join("\n"));
  }
  return `WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:${Math.round(window.start * 90000)}\n\n${output.join("\n\n")}\n`;
}
