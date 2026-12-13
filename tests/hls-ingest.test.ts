import { beforeAll, afterAll, it, expect, vi } from "vitest";
import {
  createServer,
  request as requestHttp,
  type RequestOptions,
} from "node:http";
import { mkdtemp, rm, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCipheriv } from "node:crypto";
import { createSourceDownloader } from "../packages/media/processing/ingest.js";
import {
  runMediaProcess,
  probeSource,
} from "../packages/media/processing/encode.js";
import { config } from "../packages/core/infrastructure/config.js";
const remuxFault = vi.hoisted(() => ({
  mode: "" as "" | "cancel" | "timeout",
  started: false,
  cancel: undefined as undefined | (() => void),
}));
vi.mock("../packages/media/processing/process.js", async (original) => {
  const actual =
    await original<typeof import("../packages/media/processing/process.js")>();
  return {
    ...actual,
    runMediaProcess: (binary: string, args: string[], options: any = {}) => {
      const remux = args.at(-1)?.endsWith("source.mkv");
      if (remux && remuxFault.mode) {
        remuxFault.started = true;
        args = [...args];
        if (remuxFault.mode === "timeout")
          args.splice(args.indexOf("-i"), 0, "-re");
      }
      const result = actual.runMediaProcess(binary, args, options);
      if (remux && remuxFault.mode === "cancel")
        queueMicrotask(() => remuxFault.cancel?.());
      return result;
    },
  };
});
let dir: string, port: number;
let next = 0;
const bodies = new Map<string, Buffer | string>(),
  redirects = new Map<string, string>(),
  hits: string[] = [],
  ranges: string[] = [];
const server = createServer((req, res) => {
  const path = new URL(req.url!, "http://fixture").pathname;
  hits.push(path);
  if (redirects.has(path)) {
    res.writeHead(302, { Location: redirects.get(path) });
    res.end();
    return;
  }
  if (path === "/stall") {
    res.writeHead(200);
    res.write("#EXTM3U\n");
    return;
  }
  const data = bodies.get(path);
  if (data === undefined) {
    res.writeHead(404);
    res.end();
    return;
  }
  const bytes = Buffer.from(data);
  if (req.headers.range) {
    ranges.push(req.headers.range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range)!;
    const start = +m[1],
      end = +m[2];
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
    });
    res.end(bytes.subarray(start, end + 1));
  } else res.end(bytes);
});
const ingest = createSourceDownloader({
  resolve: async (host) => [
    {
      address: host === "private.example" ? "10.0.0.1" : "93.184.216.34",
      family: 4,
    },
  ],
  open: (url, options, cb) =>
    requestHttp(
      new URL(url.pathname + url.search, `http://127.0.0.1:${port}`),
      { ...options, lookup: undefined } as RequestOptions,
      cb,
    ),
});
const url = (path: string) => "http://public.example" + path;
const prepare = async (path: string, options: any = {}) => {
  const { prepareRemoteSource } = await import(
    "../packages/media/hls/remote-source.js"
  );
  const target = join(dir, "result-" + next++);
  const result = await prepareRemoteSource(url(path), target, ingest, options);
  return { ...result, target };
};
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "hls-ingest-"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as any).port;
  for (const type of ["mpegts", "fmp4"]) {
    const folder = join(dir, type);
    await import("node:fs/promises").then((x) => x.mkdir(folder));
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=160x90:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "2.5",
      "-c:v",
      "libx264",
      "-g",
      "24",
      "-threads",
      "1",
      "-c:a",
      "aac",
      "-hls_time",
      "1",
      "-hls_segment_type",
      type,
      "-hls_playlist_type",
      "vod",
      "-hls_list_size",
      "0",
      join(folder, "index.m3u8"),
    ]);
    for (const name of await readdir(folder))
      bodies.set("/" + type + "/" + name, await readFile(join(folder, name)));
  }
  bodies.set("/file.mp4", await readFile(join(dir, "fmp4/init.mp4"))); // replaced with an actual single source below
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-i",
    join(dir, "mpegts/index0.ts"),
    "-c",
    "copy",
    join(dir, "single.mp4"),
  ]);
  bodies.set("/file.mp4", await readFile(join(dir, "single.mp4")));
  redirects.set("/entry", "/mpegts/index.m3u8");
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(dir, { recursive: true, force: true });
});
it("keeps ordinary source bytes unchanged and resolves redirected HLS relative to its final URL", async () => {
  const single = await prepare("/file.mp4");
  expect(await readFile(single.target)).toEqual(bodies.get("/file.mp4"));
  expect(single.size).toBe(single.acceptedBytes);
  const r = await prepare("/entry");
  const p = await probeSource(r.target);
  expect(p).toMatchObject({
    hasVideo: true,
    hasAudio: true,
    width: 160,
    height: 90,
  });
  expect(p.duration).toBeGreaterThan(1.4);
  expect(r.acceptedBytes).toBeGreaterThan(r.size * 0.5);
});
it.each(["mpegts", "fmp4"])(
  "materializes %s segments into a self-contained source with real decoded media",
  async (type) => {
    const r = await prepare("/" + type + "/index.m3u8");
    expect((await probeSource(r.target)).duration).toBeGreaterThan(1.4);
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      r.target,
      "-f",
      "null",
      "-",
    ]);
  },
);
it("selects the highest variant and its default separate audio without fetching other renditions", async () => {
  bodies.set(
    "/master.m3u8",
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Other",URI="/not-selected.m3u8"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Default, audio",DEFAULT=YES,URI="/fmp4/index.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=80x48\n/not-selected.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=160x90,AUDIO="a"\n/mpegts/index.m3u8\n',
  );
  hits.length = 0;
  const r = await prepare("/master.m3u8");
  expect((await probeSource(r.target)).hasAudio).toBe(true);
  expect(hits).toContain("/fmp4/index.m3u8");
  expect(hits).not.toContain("/not-selected.m3u8");
});
it("fetches explicit and implicit byte ranges including fMP4 initialization using validated206 responses", async () => {
  const names = String(bodies.get("/fmp4/index.m3u8"))
      .split("\n")
      .filter((x) => x && !x.startsWith("#")),
    parts = [
      Buffer.from(bodies.get("/fmp4/init.mp4")!),
      ...names.map((n) => Buffer.from(bodies.get("/fmp4/" + n)!)),
    ];
  bodies.set("/ranged.bin", Buffer.concat(parts));
  bodies.set(
    "/ranges.m3u8",
    `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="ranged.bin",BYTERANGE="${parts[0].length}@0"\n` +
      parts
        .slice(1)
        .map(
          (p, i) =>
            `#EXTINF:1,\n#EXT-X-BYTERANGE:${p.length}${i === 0 ? "@" + parts[0].length : ""}\nranged.bin\n`,
        )
        .join("") +
      "#EXT-X-ENDLIST\n",
  );
  ranges.length = 0;
  const r = await prepare("/ranges.m3u8");
  expect((await probeSource(r.target)).duration).toBeGreaterThan(1.4);
  expect(ranges).toHaveLength(parts.length);
  expect(r.acceptedBytes).toBe(
    Buffer.byteLength(String(bodies.get("/ranges.m3u8"))) +
      parts.reduce((sum, b) => sum + b.length, 0),
  );
});
it("decrypts AES128 media sequence IVs, explicit IVs and rotated keys before retaining media", async () => {
  const names = String(bodies.get("/mpegts/index.m3u8"))
    .split("\n")
    .filter((x) => x && !x.startsWith("#"));
  let manifest = "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:7\n";
  names.forEach((n, i) => {
    const key = Buffer.alloc(16, i + 1),
      iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(BigInt(i === 1 ? 19 : i + 7), 8);
    const cipher = createCipheriv("aes-128-cbc", key, iv),
      encrypted = Buffer.concat([
        cipher.update(Buffer.from(bodies.get("/mpegts/" + n)!)),
        cipher.final(),
      ]);
    bodies.set("/key" + i, key);
    bodies.set("/encrypted" + i, encrypted);
    manifest += `#EXT-X-KEY:METHOD=AES-128,URI="key${i}"${i === 1 ? ",IV=0x" + iv.toString("hex") : ""}\n#EXTINF:1,\nencrypted${i}\n`;
  });
  bodies.set("/encrypted.m3u8", manifest + "#EXT-X-ENDLIST\n");
  expect(
    (await probeSource((await prepare("/encrypted.m3u8")).target)).duration,
  ).toBeGreaterThan(1.4);
});
it.each(["segment", "map", "key", "redirect", "dns"])(
  "blocks private/nonHTTP references: %s",
  async (type) => {
    const unsafe =
      type === "dns"
        ? "http://private.example/x"
        : type === "map"
          ? "file:///etc/passwd"
          : "http://127.0.0.1/x";
    if (type === "redirect")
      redirects.set("/bad-ref", "http://169.254.169.254/latest/meta-data/");
    const prefix =
      type === "map"
        ? `#EXT-X-MAP:URI="${unsafe}"\n`
        : type === "key"
          ? `#EXT-X-KEY:METHOD=AES-128,URI="${unsafe}"\n`
          : "";
    bodies.set(
      "/blocked-" + type,
      `#EXTM3U\n#EXT-X-TARGETDURATION:1\n${prefix}#EXTINF:1,\n${type === "redirect" ? "/bad-ref" : type === "segment" || type === "dns" ? unsafe : "/mpegts/index0.ts"}\n#EXT-X-ENDLIST\n`,
    );
    await expect(prepare("/blocked-" + type)).rejects.toMatchObject({
      code: "SOURCE_ADDRESS_BLOCKED",
    });
  },
);
it.each([
  ["live", "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nx.ts\n"],
  [
    "drm",
    '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"\n#EXTINF:1,\nx.ts\n#EXT-X-ENDLIST\n',
  ],
  [
    "implicit-range",
    "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-BYTERANGE:10\n#EXTINF:1,\nx.ts\n#EXT-X-ENDLIST\n",
  ],
  [
    "duration",
    "#EXTM3U\n#EXT-X-TARGETDURATION:8000\n#EXTINF:8000,\nx.ts\n#EXT-X-ENDLIST\n",
  ],
  [
    "variables",
    '#EXTM3U\n#EXT-X-DEFINE:NAME="x",VALUE="foo"\n#EXTINF:1,\n{$x}.ts\n#EXT-X-ENDLIST\n',
  ],
  [
    "mixed",
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nx.m3u8\n#EXTINF:1,\nx.ts\n#EXT-X-ENDLIST\n",
  ],
])(
  "rejects unsupported/malformed %s playlists before fetching media",
  async (name, body) => {
    bodies.set("/invalid-" + name, body);
    await expect(prepare("/invalid-" + name)).rejects.toMatchObject({
      code: "SOURCE_HLS_UNSUPPORTED",
    });
  },
);
it("bounds recursive playlist graphs, parsed manifests and aggregate bytes and removes partial outputs", async () => {
  bodies.set("/cycle", "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n/cycle\n");
  await expect(prepare("/cycle")).rejects.toMatchObject({
    code: "SOURCE_HLS_UNSUPPORTED",
  });
  bodies.set("/huge", "#EXTM3U\n" + "#".repeat(1024 ** 2));
  await expect(prepare("/huge")).rejects.toMatchObject({
    code: "SOURCE_HLS_UNSUPPORTED",
  });
  await expect(
    prepare("/mpegts/index.m3u8", { maxBytes: 1000 }),
  ).rejects.toMatchObject({ code: "SOURCE_TOO_LARGE" });
  expect((await readdir(dir)).filter((n) => n.includes(".remote-"))).toEqual(
    [],
  );
});
it("preserves cancellation/timeouts and never supplies disguised playlists to FFmpeg", async () => {
  const controller = new AbortController();
  const promise = prepare("/stall", { signal: controller.signal });
  setTimeout(() => controller.abort(new Error("stop-hls")), 30);
  await expect(promise).rejects.toThrow("stop-hls");
  await expect(prepare("/stall", { timeoutMs: 40 })).rejects.toMatchObject({
    code: "SOURCE_TIMEOUT",
  });
  bodies.set(
    "/disguised",
    "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n",
  );
  bodies.set(
    "/outer",
    "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n/disguised\n#EXT-X-ENDLIST\n",
  );
  await expect(prepare("/outer")).rejects.toThrow();
});
it("preserves duration across declared transport-stream discontinuities", async () => {
  const body = String(bodies.get("/mpegts/index.m3u8")),
    entries = body.split("\n").filter((x) => x && !x.startsWith("#"));
  const block = entries
    .map((n, i) => `#EXTINF:${i === 2 ? "0.5" : "1"},\n/mpegts/${n}\n`)
    .join("");
  bodies.set(
    "/discontinuous",
    `#EXTM3U\n#EXT-X-TARGETDURATION:1\n${block}#EXT-X-DISCONTINUITY\n${block}#EXT-X-ENDLIST\n`,
  );
  expect(
    (await probeSource((await prepare("/discontinuous")).target)).duration,
  ).toBeGreaterThan(4.9);
});
it.each(["HTML", "playlist"])(
  "rejects a valid first segment followed by a nonmedia %s body instead of accepting a truncated import",
  async (kind) => {
    bodies.set(
      "/later-invalid",
      kind === "HTML"
        ? "<html>expired signed URL</html>".repeat(50)
        : String(bodies.get("/mpegts/index.m3u8")),
    );
    bodies.set(
      "/partial",
      "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n/mpegts/index0.ts\n#EXTINF:1,\n/later-invalid\n#EXT-X-ENDLIST\n",
    );
    await expect(prepare("/partial")).rejects.toThrow();
  },
);
it("normalizes fMP4 timestamp restarts across discontinuities and retains every decoded frame", async () => {
  const body = String(bodies.get("/fmp4/index.m3u8")),
    entries = body.split("\n").filter((x) => x && !x.startsWith("#")),
    block = entries
      .map((n, i) => `#EXTINF:${i === 2 ? "0.5" : "1"},\n/fmp4/${n}\n`)
      .join("");
  bodies.set(
    "/fmp4-discontinuous",
    `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="/fmp4/init.mp4"\n${block}#EXT-X-DISCONTINUITY\n${block}#EXT-X-ENDLIST\n`,
  );
  const r = await prepare("/fmp4-discontinuous");
  expect((await probeSource(r.target)).duration).toBeGreaterThan(4.9);
  const raw = await runMediaProcess(config.ffprobe, [
    "-v",
    "error",
    "-count_frames",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=nb_read_frames",
    "-of",
    "json",
    r.target,
  ]);
  expect(Number(JSON.parse(raw).streams[0].nb_read_frames)).toBe(120);
});
it.each(["cancel", "timeout"] as const)(
  "retains the original %s reason during actual remux and cleans its partial output",
  async (mode) => {
    const controller = new AbortController(),
      reason = new Error("original remux cancellation");
    remuxFault.mode = mode;
    remuxFault.started = false;
    remuxFault.cancel = () => controller.abort(reason);
    try {
      const p = prepare("/mpegts/index.m3u8", {
        signal: controller.signal,
        timeoutMs: 1000,
      });
      if (mode === "cancel") await expect(p).rejects.toBe(reason);
      else
        await expect(p).rejects.toMatchObject({
          code: "SOURCE_TIMEOUT",
          permanent: false,
        });
      expect(remuxFault.started).toBe(true);
      expect(
        (await readdir(dir)).filter((n) => n.startsWith(".remote-")),
      ).toEqual([]);
    } finally {
      remuxFault.mode = "";
      remuxFault.cancel = undefined;
    }
  },
);
