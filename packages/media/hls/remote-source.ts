import { mkdtemp, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { config } from "../../core/infrastructure/config.js";
import {
  downloadSource,
  SourceError,
  validateSourceUrl,
  type DownloadOptions,
} from "../processing/ingest.js";
import {
  parseHls,
  unsupported,
  type HlsKey,
  type HlsMedia,
} from "./hls-playlist.js";
import { runMediaProcess, sourceFormats } from "../processing/process.js";
import { probeSource } from "../processing/encode.js";
import { materializeHlsTrack } from "./hls-materialize.js";
/** Materialize finite HLS without ever giving a playlist to FFmpeg. */
export async function prepareRemoteSource(
  address: string,
  destination: string,
  ingest = downloadSource,
  options: { signal?: AbortSignal; maxBytes?: number; timeoutMs?: number } = {},
) {
  const maxBytes = options.maxBytes ?? config.maxBytes;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > config.maxBytes
  )
    throw new SourceError("SOURCE_TOO_LARGE");
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const timer = setTimeout(
    () => controller.abort(new SourceError("SOURCE_TIMEOUT", false)),
    options.timeoutMs ?? 15 * 60000,
  );
  let root: string | undefined;
  let acceptedBytes = 0,
    files = 0,
    playlists = 0,
    segments = 0,
    completed = false;
  try {
    signal.throwIfAborted();
    root = await mkdtemp(join(dirname(destination), ".remote-"));
    const fetch = async (
      url: string,
      limit = maxBytes,
      extra: Pick<DownloadOptions, "byteRange"> = {},
    ) => {
      signal.throwIfAborted();
      if (acceptedBytes >= maxBytes) throw new SourceError("SOURCE_TOO_LARGE");
      const path = join(root!, `download-${files++}`);
      let resolved = validateSourceUrl(url).href;
      const size = await ingest(resolved, path, {
        ...extra,
        signal,
        maxBytes: Math.min(limit, maxBytes - acceptedBytes),
        onResolvedUrl: (url) => {
          resolved = validateSourceUrl(url).href;
        },
      });
      signal.throwIfAborted();
      acceptedBytes += size;
      if (!Number.isSafeInteger(size) || size < 1 || acceptedBytes > maxBytes)
        throw new SourceError("SOURCE_TOO_LARGE");
      return { path, resolved, size };
    };
    const first = await fetch(address);
    const handle = await open(first.path, "r");
    const prefix = Buffer.alloc(16);
    try {
      await handle.read(prefix, 0, prefix.length, 0);
    } finally {
      await handle.close();
    }
    if (!prefix.subarray(0, 7).equals(Buffer.from("#EXTM3U"))) {
      await rename(first.path, destination);
      completed = true;
      return { size: first.size, acceptedBytes };
    }
    type Download = Awaited<ReturnType<typeof fetch>>;
    const playlist = async (url: string, initial?: Download) => {
      if (++playlists > 16) throw unsupported();
      const body = initial ?? (await fetch(url, 1024 ** 2));
      if (body.size > 1024 ** 2) throw unsupported();
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(
          await readFile(body.path),
        );
      } catch {
        throw unsupported();
      }
      return { parsed: parseHls(text, body.resolved), resolved: body.resolved };
    };
    const select = async (
      url: string,
      depth: number,
      ancestors: Set<string>,
      initial?: Download,
    ): Promise<{ video: HlsMedia; audio?: HlsMedia }> => {
      if (depth > 4 || ancestors.has(url)) throw unsupported();
      const { parsed, resolved } = await playlist(url, initial);
      if (ancestors.has(resolved)) throw unsupported();
      if (parsed.kind === "media") return { video: parsed };
      const next = new Set([...ancestors, url, resolved]);
      const variant = parsed.variants
        .slice()
        .sort((a, b) => b.area - a.area || b.bandwidth - a.bandwidth)[0];
      const selected = await select(variant.url, depth + 1, next);
      if (variant.audio) {
        const audio = parsed.audio
          .filter((a) => a.group === variant.audio)
          .sort((a, b) => b.rank - a.rank)[0];
        if (!audio) throw unsupported();
        if (audio.url) {
          const other = await playlist(audio.url);
          if (other.parsed.kind !== "media") throw unsupported();
          selected.audio = other.parsed;
        }
      }
      return selected;
    };
    const selected = await select(first.resolved, 0, new Set(), first);
    const keys = new Map<HlsKey, Buffer>();
    segments =
      selected.video.segments.length + (selected.audio?.segments.length ?? 0);
    if (segments > 10000) throw unsupported();
    const video = await materializeHlsTrack(
      selected.video,
      root,
      "primary",
      fetch,
      keys,
      signal,
      maxBytes,
    );
    const audio = selected.audio
      ? await materializeHlsTrack(
          selected.audio,
          root,
          "audio",
          fetch,
          keys,
          signal,
          maxBytes,
        )
      : undefined;
    const output = join(root, "source.mkv");
    const input = (path: string) => [
      "-fflags",
      "+genpts",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      sourceFormats,
      "-i",
      path,
    ];
    await runMediaProcess(
      config.ffmpeg,
      [
        "-v",
        "error",
        "-nostdin",
        "-y",
        ...input(video),
        ...(audio ? input(audio) : []),
        "-map",
        "0:V:0?",
        "-map",
        audio ? "1:a:0" : "0:a:0?",
        "-c",
        "copy",
        "-sn",
        "-dn",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-avoid_negative_ts",
        "make_zero",
        "-fs",
        String(maxBytes + 1),
        "-f",
        "matroska",
        output,
      ],
      { signal, timeout: 15 * 60000 },
    );
    signal.throwIfAborted();
    const size = (await stat(output)).size;
    if (size < 1 || size > maxBytes) throw new SourceError("SOURCE_TOO_LARGE");
    await probeSource(output, signal);
    signal.throwIfAborted();
    await rename(output, destination);
    completed = true;
    return { size, acceptedBytes };
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    if (root) await rm(root, { recursive: true, force: true });
    if (!completed) await rm(destination, { force: true });
  }
}
