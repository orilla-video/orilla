import type { MediaOutput } from "../../core/types.js";
import type { InputFile } from "../../core/assets/inputs.js";
import { config } from "../../core/infrastructure/config.js";
import { measuredAudioDuration } from "./audio-duration.js";
import { probeSource } from "../processing/encode.js";
import { encodeAudioHls } from "./audio-hls.js";
import { normalizationFilter } from "./audio.js";
import { InvalidMediaError } from "../processing/process.js";
export interface AlternateAudioOptions {
  startTime?: number;
  normalizeAudio?: boolean;
  signal?: AbortSignal;
}
/** Keep source bytes untouched; align the extracted audio with the owning asset timeline. */
export async function encodeAlternateAudio(
  input: string,
  directory: string,
  duration: number,
  options: AlternateAudioOptions = {},
): Promise<MediaOutput & { inputFile: InputFile; sourceDuration: number }> {
  const start = options.startTime ?? 0;
  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > config.maxDuration ||
    !Number.isFinite(start) ||
    start < 0 ||
    start > config.maxDuration
  )
    throw new InvalidMediaError("Invalid alternate audio timeline.");
  options.signal?.throwIfAborted();
  const source = await probeSource(input, options.signal);
  if (!source.hasAudio)
    throw new InvalidMediaError("Alternate input has no audio.");
  const sourceDuration = source.hasVideo
    ? await measuredAudioDuration(
        input,
        source.inputFile.tracks?.find((track) => track.type === "audio")
          ?.sample_rate ?? NaN,
        options.signal,
      )
    : source.duration;
  const timeline = `asetpts=PTS-STARTPTS,aresample=48000,apad,atrim=start=${start}:duration=${duration},asetpts=PTS-STARTPTS`;
  const normalization = options.normalizeAudio
    ? await normalizationFilter(input, options.signal, timeline)
    : undefined;
  const output = await encodeAudioHls(
    { duration, audioChannels: source.audioChannels },
    input,
    directory,
    timeline + (normalization ? "," + normalization : ""),
    options.signal,
  );
  return { ...output, inputFile: source.inputFile, sourceDuration };
}
