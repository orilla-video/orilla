export class InvalidCaptions extends Error {}
const invalid = () => new InvalidCaptions("INVALID_CAPTION_FILE");
const timestamp = (value: string, srt: boolean) => {
  const match = /^(?:(\d{2,}):)?(\d{2}):(\d{2})([.,])(\d{3})$/.exec(value);
  if (
    !match ||
    (!srt && match[4] !== ".") ||
    Number(match[2]) > 59 ||
    Number(match[3]) > 59
  )
    throw invalid();
  const seconds =
    Number(match[1] ?? 0) * 3600 +
    Number(match[2]) * 60 +
    Number(match[3]) +
    Number(match[5]) / 1000;
  if (seconds > 604800) throw invalid();
  return seconds;
};
/** Bounded UTF-8 SRT/WebVTT ingest. Preserve WebVTT cue settings, identifiers and blocks. */
export function normalizeCaptions(
  bytes: Uint8Array,
  options: { allowEmpty?: boolean } = {},
) {
  if (bytes.length > 5 * 1024 * 1024)
    throw new InvalidCaptions("CAPTION_FILE_TOO_LARGE");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .replace(/\r\n?/g, "\n");
  } catch {
    throw invalid();
  }
  if (text.includes("\0")) throw invalid();
  const vtt = /^WEBVTT(?:[ \t][^\n]*)?\n/.test(text + "\n");
  const blocks = text.trimEnd().split(/\n[ \t]*\n/);
  if (vtt) {
    const header = blocks.shift()!;
    if (header.includes("-->")) throw invalid();
  }
  const output: string[] = [];
  let cues = 0,
    previousStart = -1;
  for (const block of blocks) {
    if (!block.trim()) continue;
    if (
      vtt &&
      /^(NOTE(?:[ \t]|\n|$)|STYLE(?:\n|$)|REGION(?:\n|$))/.test(block)
    ) {
      output.push(block);
      continue;
    }
    const lines = block.split("\n");
    const index = lines[0].includes("-->") ? 0 : 1;
    if (!vtt && index === 1 && !/^\d+$/.test(lines[0])) throw invalid();
    if (index === 1 && lines[0].includes("-->")) throw invalid();
    const timing = /^(\S+)[ \t]+-->[ \t]+(\S+)(.*)$/.exec(lines[index] ?? "");
    if (!timing) throw invalid();
    const start = timestamp(timing[1], !vtt),
      end = timestamp(timing[2], !vtt);
    if (end <= start || start < previousStart) throw invalid();
    previousStart = start;
    if (++cues > 50000) throw new InvalidCaptions("CAPTION_CUE_LIMIT");
    // SRT positioning syntax is not a WebVTT cue setting. Plain text and WebVTT
    // supported inline tags remain data; they are never inserted into app HTML.
    lines[index] =
      `${timing[1].replace(",", ".")} --> ${timing[2].replace(",", ".")}${vtt ? timing[3] : ""}`;
    output.push(lines.join("\n"));
  }
  if (!cues && !options.allowEmpty) throw invalid();
  return {
    text:
      "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n" +
      output.join("\n\n") +
      "\n",
    cues,
  };
}
