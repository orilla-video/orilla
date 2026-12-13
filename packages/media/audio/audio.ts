import { randomBytes } from "node:crypto";
import { config } from "../../core/infrastructure/config.js";
import {
  InvalidMediaError,
  runMediaProcess,
  sourceFormats,
} from "../processing/process.js";

export { audioBitrate } from "../../core/assets/media.js";

/** Analyze the retained source once; only numeric measurements enter the render filter. */
export async function normalizationFilter(
  input: string,
  signal?: AbortSignal,
  preFilter?: string,
): Promise<string | undefined> {
  // FFmpeg 6/7 write loudnorm reports to stderr. Give this filter a unique
  // name so embedded metadata cannot impersonate the report.
  const filter = "loudnorm@orilla_" + randomBytes(16).toString("hex");
  const raw = await runMediaProcess(
    config.ffmpeg,
    [
      "-hide_banner",
      "-v",
      "info",
      "-nostats",
      "-nostdin",
      "-xerror",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      sourceFormats,
      "-i",
      input,
      "-map",
      "0:a:0",
      "-vn",
      "-sn",
      "-dn",
      "-af",
      (preFilter ? preFilter + "," : "") +
        filter +
        "=I=-24:TP=-2:LRA=11:print_format=json",
      "-f",
      "null",
      "-",
    ],
    { signal, timeout: 3 * 60 * 60 * 1000, captureStderr: true },
  );
  let report: Record<string, unknown>;
  try {
    const marker = "[" + filter + " @ ";
    const index = raw.lastIndexOf(marker);
    if (index < 0) throw new Error();
    const match = /^[^\]\r\n]+\]\s*(\{[^{}]+\})/.exec(
      raw.slice(index + marker.length),
    );
    if (!match) throw new Error();
    report = JSON.parse(match[1]);
    if (!report || typeof report !== "object") throw new Error();
  } catch {
    throw new InvalidMediaError("Invalid audio loudness report");
  }
  // Silence and signals below the measurement gate have no integrated loudness.
  // Amplifying them would amplify noise rather than normalize a measured program.
  if (report.input_i === "-inf") return undefined;
  const number = (name: string, min: number, max: number) => {
    const value = report[name],
      n =
        typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    if (!Number.isFinite(n) || n < min || n > max)
      throw new InvalidMediaError("Invalid audio loudness measurement");
    return n;
  };
  const integrated = number("input_i", -99, 0),
    peak = number("input_tp", -99, 99),
    range = number("input_lra", 0, 99),
    threshold = number("input_thresh", -99, 0),
    offset = number("target_offset", -99, 99);
  const targetRange = Math.min(50, Math.max(11, range));
  return `loudnorm=I=-24:TP=-2:LRA=${targetRange}:measured_I=${integrated}:measured_TP=${peak}:measured_LRA=${range}:measured_thresh=${threshold}:offset=${offset}:linear=true`;
}
