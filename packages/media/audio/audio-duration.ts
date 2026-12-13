import { config } from "../../core/infrastructure/config.js";
import {
  runMediaProcess,
  sourceFormats,
  InvalidMediaError,
} from "../processing/process.js";

/** ADTS/MP3 bitrate estimates are not a clock. Scan decoded primary audio timestamps in bounded memory. */
export async function measuredAudioDuration(
  path: string,
  sampleRate: number,
  signal?: AbortSignal,
  allowHls = false,
) {
  if (!Number.isFinite(sampleRate) || sampleRate < 1 || sampleRate > 768000)
    throw new InvalidMediaError("Invalid audio sample rate");
  let pending = "",
    first: number | undefined,
    previous: number | undefined,
    end = 0,
    count = 0;
  const line = (value: string) => {
    if (!value.trim()) return;
    const [timestamp, samples] = value.split(","),
      time = Number(timestamp),
      size = Number(samples);
    if (
      !timestamp?.trim() ||
      !Number.isFinite(time) ||
      !Number.isInteger(size) ||
      size <= 0 ||
      size > 1048576
    )
      throw new InvalidMediaError("Invalid audio timestamp");
    const tick = Math.round(time * sampleRate);
    if (
      !Number.isSafeInteger(tick) ||
      (previous !== undefined && tick < previous - 1)
    )
      throw new InvalidMediaError("Audio timestamps must increase");
    first ??= tick;
    previous = tick;
    end = Math.max(end, tick + size);
    count++;
    if (end - first > config.maxDuration * sampleRate + 1)
      throw new InvalidMediaError("Audio duration exceeds limits");
  };
  await runMediaProcess(
    config.ffprobe,
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      allowHls ? `${sourceFormats},hls` : sourceFormats,
      "-select_streams",
      "a:0",
      "-show_frames",
      "-show_entries",
      "frame=best_effort_timestamp_time,nb_samples",
      "-of",
      "csv=p=0",
      path,
    ],
    {
      signal,
      timeout: 3 * 60 * 60 * 1000,
      onStdout(chunk) {
        pending += chunk;
        let stop: number;
        while ((stop = pending.indexOf("\n")) >= 0) {
          line(pending.slice(0, stop));
          pending = pending.slice(stop + 1);
        }
        if (pending.length > 8192)
          throw new InvalidMediaError("Invalid audio timestamp record");
      },
    },
  );
  if (pending) line(pending);
  const duration = (end - (first ?? 0)) / sampleRate;
  if (
    !count ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > config.maxDuration
  )
    throw new InvalidMediaError("Audio duration exceeds limits");
  return duration;
}
