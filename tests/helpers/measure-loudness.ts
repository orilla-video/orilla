import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "../../packages/core/infrastructure/config.js";

const execute = promisify(execFile);

// Independently measure decoded output. FFmpeg 6 and 7 emit the loudnorm
// report on stderr and do not support the newer stats_file option.
export async function measureLoudness(path: string) {
  const { stderr } = await execute(
    config.ffmpeg,
    [
      "-hide_banner",
      "-nostdin",
      "-nostats",
      "-v",
      "info",
      "-protocol_whitelist",
      /^https?:/.test(path) ? "http,https,tcp,tls,crypto" : "file,crypto,data",
      "-i",
      path,
      "-map",
      "0:a:0",
      "-vn",
      "-af",
      "loudnorm=I=-24:TP=-2:LRA=11:print_format=json",
      "-f",
      "null",
      "-",
    ],
    { timeout: 60000, maxBuffer: 1024 * 1024 },
  ).catch(() => {
    // A test URL can contain a short-lived playback token.
    throw new Error("Cannot measure the decoded audio.");
  });
  const match = /^\[Parsed_loudnorm_\d+ @ [^\]\r\n]+\]\s*(\{[^{}]+\})/m.exec(
    stderr,
  );
  if (!match) throw new Error("Missing loudness report.");
  return JSON.parse(match[1]) as { input_i: string; input_tp: string };
}
