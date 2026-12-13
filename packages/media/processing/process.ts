import { spawn } from "node:child_process";

export class InvalidMediaError extends Error {
  readonly code = "INVALID_MEDIA";
}
export class MediaProcessError extends Error {}
export const sourceFormats =
  "mov,matroska,webm,avi,mpegts,mpeg,ogg,flv,asf,mxf,mp3,wav,flac,aac,aiff";

/** No shell, bounded diagnostics, cancellation and timeout kill the entire subprocess group. */
export function runMediaProcess(
  binary: string,
  args: string[],
  options: {
    signal?: AbortSignal;
    timeout?: number;
    onStdout?: (chunk: string) => void;
    /** Use the bounded stderr tail for filters that log measurements. */
    captureStderr?: boolean;
  } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason ?? new Error("Aborted"));
      return;
    }
    const child = spawn(binary, args, {
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "",
      forcedError: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid)
          process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        /* exited */
      }
    };
    const stop = (error: Error) => {
      if (forcedError) return;
      forcedError = error;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 1000);
    };
    const abort = () =>
      stop(new MediaProcessError("Media operation cancelled"));
    const timer = setTimeout(
      () => stop(new MediaProcessError("Media operation timed out")),
      options.timeout ?? 120_000,
    );
    options.signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => {
      if (options.onStdout) {
        try {
          options.onStdout(chunk.toString());
        } catch (error) {
          stop(
            error instanceof Error
              ? error
              : new MediaProcessError("Invalid media output"),
          );
        }
      } else {
        stdout += chunk.toString();
        if (stdout.length > 8 * 1024 * 1024)
          stop(new MediaProcessError("Media output exceeded limit"));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8192);
    });
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
    };
    child.on("error", (error) => {
      cleanup();
      reject(error);
    });
    child.on("close", (code, signal) => {
      cleanup();
      if (forcedError) reject(forcedError);
      else if (code !== 0) {
        const ErrorClass =
          signal ||
          /No space left|Permission denied|Cannot allocate memory|Unknown encoder|Resource temporarily unavailable|Too many open files/i.test(
            stderr,
          )
            ? MediaProcessError
            : InvalidMediaError;
        // Info-level logs can contain untrusted metadata and local paths.
        reject(
          new ErrorClass(
            options.captureStderr
              ? "Media measurement failed"
              : `Media command failed: ${stderr}`,
          ),
        );
      } else resolve(options.captureStderr ? stderr : stdout);
    });
  });
}
