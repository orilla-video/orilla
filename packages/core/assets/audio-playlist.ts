import { audioBitrate } from "./media.js";
export interface PrimaryAudio {
  name?: string;
  language_code?: string;
  max_channels?: number;
}
export interface AlternateAudio {
  id: string;
  name: string;
  language_code: string;
  max_channels: number;
}
const quoted = (value: string) => {
  if (/["\x00-\x1f\x7f]/.test(value))
    throw new Error("Invalid audio manifest metadata.");
  return '"' + value + '"';
};
/** Alternate languages use the asset's independent elementary HLS presentation. */
export function addAudioRenditions(
  text: string,
  primary: PrimaryAudio,
  alternates: AlternateAudio[],
): { text: string; files: string[] } {
  if (!alternates.length) return { text, files: [] };
  const files: string[] = [],
    languages = new Set([primary.language_code?.toLowerCase()]);
  const attributes = (audio: PrimaryAudio) =>
    `NAME=${quoted(audio.name ?? "Default")}` +
    (audio.language_code ? `,LANGUAGE=${quoted(audio.language_code)}` : "");
  const channels = (count?: number) => (count ? `,CHANNELS="${count}"` : "");
  const primaryFile = "presentation/audio/index.m3u8";
  files.push(primaryFile);
  const variants = text
    .split("\n")
    .filter((line) => line.startsWith("#EXT-X-STREAM-INF:"));
  // For audio-only, the main playlist already is the primary rendition. A URI
  // pointing to that same playlist prevents hls.js from tracking/flushing it.
  const audioOnly =
    variants.length > 0 &&
    variants.every((line) => !line.includes("RESOLUTION="));
  const rows = [
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",${attributes(primary)},DEFAULT=YES,AUTOSELECT=YES${channels(primary.max_channels)}${audioOnly ? "" : `,URI="${primaryFile}"`}`,
  ];
  for (const audio of alternates) {
    if (!/^[A-Za-z0-9_-]+$/.test(audio.id))
      throw new Error("Invalid audio track ID.");
    const file = `audio/${audio.id}/index.m3u8`,
      language = audio.language_code.toLowerCase(),
      auto = !languages.has(language);
    languages.add(language);
    files.push(file);
    rows.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",${attributes(audio)},DEFAULT=NO,AUTOSELECT=${auto ? "YES" : "NO"}${channels(audio.max_channels)},URI="${file}"`,
    );
  }
  const extraBandwidth = Math.max(
    0,
    ...alternates.map(
      (a) =>
        audioBitrate(a.max_channels) - audioBitrate(primary.max_channels ?? 1),
    ),
  );
  const result = text
    .split("\n")
    .map((line) => {
      if (line.startsWith("#EXT-X-STREAM-INF:"))
        return (
          line.replace(
            /(^#EXT-X-STREAM-INF:|,)BANDWIDTH=(\d+)/,
            (_match, prefix, value) =>
              prefix + "BANDWIDTH=" + (Number(value) + extraBandwidth),
          ) + ',AUDIO="audio"'
        );
      if (line.trim() && !line.startsWith("#")) {
        const file = "presentation/" + line.trim();
        if (!files.includes(file)) files.push(file);
        return file;
      }
      return line;
    })
    .join("\n");
  return {
    text: result.replace(/(#EXTM3U\r?\n)/, "$1" + rows.join("\n") + "\n"),
    files,
  };
}
