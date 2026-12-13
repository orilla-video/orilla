import { afterAll, beforeAll, expect, it } from "vitest";
import {
  createServer,
  request as httpRequest,
  type RequestOptions,
} from "node:http";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  writeFile,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCipheriv } from "node:crypto";
import { createSourceDownloader } from "../packages/media/processing/ingest.js";
import { config } from "../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../packages/media/processing/process.js";
import { probeSource } from "../packages/media/processing/encode.js";
import { prepareRemoteSource } from "../packages/media/hls/remote-source.js";
let dir: string,
  port: number,
  next = 0;
const objects = new Map<string, Buffer | string>(),
  queues = new Map<string, Buffer[]>(),
  hits: string[] = [],
  ranges: string[] = [];
const server = createServer((req, res) => {
  const url = new URL(req.url!, "http://owned.invalid");
  hits.push(url.pathname);
  if (url.pathname === "/redirect-init") {
    res.writeHead(302, { location: "http://private.example/blocked-init" });
    res.end();
    return;
  }
  if (url.pathname === "/stall-later-init") {
    res.writeHead(200);
    res.write("owned partial initialization");
    return;
  }
  const queued = queues.get(url.pathname);
  const value = queued?.length ? queued.shift() : objects.get(url.pathname);
  if (value === undefined) {
    res.statusCode = 404;
    res.end();
    return;
  }
  const bytes = Buffer.from(value);
  if (req.headers.range) {
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range)!;
    ranges.push(req.headers.range);
    const start = Number(match[1]),
      end = Number(match[2]);
    res.writeHead(206, {
      "content-range": `bytes ${start}-${end}/${bytes.length}`,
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
    httpRequest(
      new URL(url.pathname + url.search, `http://127.0.0.1:${port}`),
      { ...options, lookup: undefined } as RequestOptions,
      cb,
    ),
});
const source = (path: string) => "http://media.example" + path;
const playlist = (body: string) =>
  `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:1\n${body}#EXT-X-ENDLIST\n`;
const entry = (map: string, segment: string) =>
  `#EXT-X-MAP:URI="${map}"\n#EXTINF:1,\n${segment}\n`;
async function prepare(
  path: string,
  options: Parameters<typeof prepareRemoteSource>[3] = {},
  download = ingest,
) {
  const target = join(dir, "result-" + next++);
  const result = await prepareRemoteSource(
    source(path),
    target,
    download,
    options,
  );
  return { ...result, target };
}
async function hashes(path: string) {
  const raw = await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-i",
    path,
    "-map",
    "0:v:0",
    "-f",
    "framemd5",
    "-",
  ]);
  return raw
    .split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(",").at(-1)!.trim());
}
// Change IDs only in owned ISO boxes. Codec data remains byte-identical.
function trackId(input: Buffer, id: number) {
  const out = Buffer.from(input);
  const walk = (start: number, end: number) => {
    for (let at = start; at + 8 <= end; ) {
      let size = out.readUInt32BE(at),
        header = 8;
      const type = out.toString("ascii", at + 4, at + 8);
      if (size === 1) {
        size = Number(out.readBigUInt64BE(at + 8));
        header = 16;
      }
      if (size === 0) size = end - at;
      if (size < header || at + size > end)
        throw Error("Invalid owned ISO fixture");
      const data = at + header;
      if (
        [
          "moov",
          "trak",
          "mdia",
          "minf",
          "stbl",
          "mvex",
          "moof",
          "traf",
          "mfra",
        ].includes(type)
      )
        walk(data, at + size);
      if (type === "tkhd")
        out.writeUInt32BE(id, data + 4 + (out[data] === 1 ? 16 : 8));
      if (["trex", "tfhd", "sidx", "tfra"].includes(type))
        out.writeUInt32BE(id, data + 4);
      at += size;
    }
  };
  walk(0, out.length);
  return out;
}
let initA: Buffer,
  segA: Buffer,
  segContinuous: Buffer,
  initB: Buffer,
  segB: Buffer,
  initOther: Buffer,
  segOther: Buffer,
  redHashes: string[],
  blueHashes: string[];
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "orilla-map-transitions-"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  for (const [name, color, rate, seconds] of [
    ["red", "red", 8, 2],
    ["blue", "blue", 8, 1],
    ["other", "green", 12, 1],
  ] as const) {
    const folder = join(dir, name);
    await mkdir(folder);
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=96x64:r=${rate}`,
      "-t",
      String(seconds),
      "-an",
      "-c:v",
      "libx264",
      "-profile:v",
      "high",
      "-pix_fmt",
      "yuv420p",
      "-bf",
      "0",
      "-g",
      String(rate),
      "-keyint_min",
      String(rate),
      "-sc_threshold",
      "0",
      "-threads",
      "1",
      "-hls_time",
      "1",
      "-hls_segment_type",
      "fmp4",
      "-hls_playlist_type",
      "vod",
      join(folder, "index.m3u8"),
    ]);
  }
  initA = await readFile(join(dir, "red/init.mp4"));
  segA = await readFile(join(dir, "red/index0.m4s"));
  segContinuous = await readFile(join(dir, "red/index1.m4s"));
  initB = trackId(await readFile(join(dir, "blue/init.mp4")), 2);
  segB = trackId(await readFile(join(dir, "blue/index0.m4s")), 2);
  initOther = await readFile(join(dir, "other/init.mp4"));
  segOther = await readFile(join(dir, "other/index0.m4s"));
  for (const [path, bytes] of [
    ["/a/init.mp4", initA],
    ["/a/one.m4s", segA],
    ["/a/two.m4s", segContinuous],
    ["/b/init.mp4", initB],
    ["/b/one.m4s", segB],
    ["/other/init.mp4", initOther],
    ["/other/one.m4s", segOther],
    ["/same-init.mp4", initA],
  ] as const)
    objects.set(path, bytes);
  const audio = join(dir, "audio");
  await mkdir(audio);
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "2",
    "-vn",
    "-c:a",
    "aac",
    "-threads",
    "1",
    "-hls_time",
    "1",
    "-hls_segment_type",
    "fmp4",
    "-hls_playlist_type",
    "vod",
    join(audio, "index.m3u8"),
  ]);
  for (const name of await readdir(audio))
    objects.set("/audio/" + name, await readFile(join(audio, name)));
  objects.set("/audio/alias.mp4", await readFile(join(audio, "init.mp4")));
  const red = join(dir, "owned-red.mp4"),
    blue = join(dir, "owned-blue.mp4");
  await writeFile(red, Buffer.concat([initA, segA]));
  await writeFile(blue, Buffer.concat([initB, segB]));
  redHashes = await hashes(red);
  blueHashes = await hashes(blue);
  expect(redHashes).toHaveLength(8);
  expect(blueHashes).toHaveLength(8);
  expect(redHashes[0]).not.toBe(blueHashes[0]);
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (dir) await rm(dir, { recursive: true, force: true });
});
it("retains all decoded frames across a new MAP, track ID and timestamp reset", async () => {
  objects.set(
    "/changed",
    playlist(
      entry("/a/init.mp4", "/a/one.m4s") +
        "#EXT-X-DISCONTINUITY\n" +
        entry("/b/init.mp4", "/b/one.m4s"),
    ),
  );
  const result = await prepare("/changed");
  expect(await hashes(result.target)).toEqual([...redHashes, ...blueHashes]);
  expect((await probeSource(result.target)).duration).toBeCloseTo(2, 1);
});
it("preserves continuous timestamps when MAP URI changes without a discontinuity", async () => {
  objects.set(
    "/continuous",
    playlist(
      entry("/a/init.mp4", "/a/one.m4s") +
        entry("/same-init.mp4", "/a/two.m4s"),
    ),
  );
  const result = await prepare("/continuous");
  expect(await hashes(result.target)).toEqual([...redHashes, ...redHashes]);
  expect((await probeSource(result.target)).duration).toBeCloseTo(2, 1);
});
it("uses independently ranged initialization sections and fragments from one resource", async () => {
  const chunks = [initA, segA, initB, segB],
    offsets = [
      0,
      initA.length,
      initA.length + segA.length,
      initA.length + segA.length + initB.length,
    ];
  objects.set("/combined.bin", Buffer.concat(chunks));
  objects.set(
    "/ranges",
    playlist(
      `#EXT-X-MAP:URI="/combined.bin",BYTERANGE="${initA.length}@0"\n#EXT-X-BYTERANGE:${segA.length}@${offsets[1]}\n#EXTINF:1,\n/combined.bin\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="/combined.bin",BYTERANGE="${initB.length}@${offsets[2]}"\n#EXT-X-BYTERANGE:${segB.length}@${offsets[3]}\n#EXTINF:1,\n/combined.bin\n`,
    ),
  );
  const before = ranges.length,
    result = await prepare("/ranges");
  expect(await hashes(result.target)).toEqual([...redHashes, ...blueHashes]);
  expect(ranges.slice(before)).toEqual(
    chunks.map(
      (bytes, i) => `bytes=${offsets[i]}-${offsets[i] + bytes.length - 1}`,
    ),
  );
});
it("decrypts MAP and media with their own key and IV across a rotation", async () => {
  const keys = [Buffer.alloc(16, 1), Buffer.alloc(16, 2), Buffer.alloc(16, 3)],
    iv = (n: number) => {
      const b = Buffer.alloc(16);
      b[15] = n;
      return b;
    };
  const encrypted = (bytes: Buffer, k: number, n: number) => {
    const cipher = createCipheriv("aes-128-cbc", keys[k], iv(n));
    return Buffer.concat([cipher.update(bytes), cipher.final()]);
  };
  keys.forEach((bytes, i) => objects.set(`/key-${i}`, bytes));
  objects.set("/init-a.enc", encrypted(initA, 0, 1));
  objects.set("/seg-a.enc", encrypted(segA, 2, 3));
  objects.set("/init-b.enc", encrypted(initB, 1, 2));
  objects.set("/seg-b.enc", encrypted(segB, 1, 2));
  objects.set(
    "/crypto",
    playlist(
      '#EXT-X-KEY:METHOD=AES-128,URI="/key-0",IV=0x1\n#EXT-X-MAP:URI="/init-a.enc"\n#EXT-X-KEY:METHOD=AES-128,URI="/key-2",IV=0x3\n#EXTINF:1,\n/seg-a.enc\n#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=AES-128,URI="/key-1",IV=0x2\n' +
        entry("/init-b.enc", "/seg-b.enc"),
    ),
  );
  const result = await prepare("/crypto");
  expect(await hashes(result.target)).toEqual([...redHashes, ...blueHashes]);
});
it("rejects a changed decoder configuration before publishing a joined source", async () => {
  objects.set(
    "/incompatible",
    playlist(
      entry("/a/init.mp4", "/a/one.m4s") +
        "#EXT-X-DISCONTINUITY\n" +
        entry("/other/init.mp4", "/other/one.m4s"),
    ),
  );
  await expect(prepare("/incompatible")).rejects.toMatchObject({
    code: "SOURCE_HLS_UNSUPPORTED",
  });
  expect(
    (await readdir(dir)).filter((name) => name.startsWith(".remote-")),
  ).toEqual([]);
});
it("rejects a MAP pixel-aspect change with identical codec extradata", async () => {
  const changed = Buffer.from(initB),
    at = changed.indexOf(Buffer.from("pasp"));
  expect(at).toBeGreaterThan(4);
  expect(changed.readUInt32BE(at - 4)).toBe(16);
  changed.writeUInt32BE(2, at + 4);
  changed.writeUInt32BE(1, at + 8);
  const aspects: string[] = [],
    configs: string[] = [];
  for (const [name, init] of [
    ["original", initB],
    ["changed", changed],
  ] as const) {
    const path = join(dir, `aspect-${name}.mp4`);
    await writeFile(path, Buffer.concat([init, segB]));
    const probe = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_data_hash",
        "sha256",
        "-show_entries",
        "stream=sample_aspect_ratio,extradata_hash",
        "-of",
        "json",
        path,
      ]),
    );
    aspects.push(probe.streams[0].sample_aspect_ratio);
    configs.push(probe.streams[0].extradata_hash);
  }
  expect(aspects).toEqual(["1:1", "2:1"]);
  expect(configs[0]).toBe(configs[1]);
  objects.set("/aspect-init.mp4", changed);
  objects.set(
    "/aspect-change",
    playlist(
      entry("/a/init.mp4", "/a/one.m4s") +
        "#EXT-X-DISCONTINUITY\n" +
        entry("/aspect-init.mp4", "/b/one.m4s"),
    ),
  );
  await expect(prepare("/aspect-change")).rejects.toMatchObject({
    code: "SOURCE_HLS_UNSUPPORTED",
  });
  expect(
    (await readdir(dir)).filter((name) => name.startsWith(".remote-")),
  ).toEqual([]);
});
it("blocks a private redirect on a later MAP through the existing pinned downloader", async () => {
  objects.set(
    "/redirected",
    playlist(
      entry("/a/init.mp4", "/a/one.m4s") +
        "#EXT-X-DISCONTINUITY\n" +
        entry("/redirect-init", "/b/one.m4s"),
    ),
  );
  await expect(prepare("/redirected")).rejects.toMatchObject({
    code: "SOURCE_ADDRESS_BLOCKED",
  });
  expect(hits).not.toContain("/blocked-init");
});
it("preserves cancellation during the later MAP download and removes partial outputs", async () => {
  objects.set(
    "/cancel-map",
    playlist(
      entry("/a/init.mp4", "/a/one.m4s") +
        "#EXT-X-DISCONTINUITY\n" +
        entry("/b/init.mp4", "/b/one.m4s"),
    ),
  );
  const controller = new AbortController(),
    reason = new Error("owned changed MAP cancellation");
  const cancelled: typeof ingest = async (url, path, options) => {
    const size = await ingest(url, path, options);
    if (url.endsWith("/b/init.mp4")) controller.abort(reason);
    return size;
  };
  await expect(
    prepare("/cancel-map", { signal: controller.signal }, cancelled),
  ).rejects.toBe(reason);
  expect(
    (await readdir(dir)).filter((name) => name.startsWith(".remote-")),
  ).toEqual([]);
});
it("re-fetches a repeated MAP URI when a fresh key declaration rotates bytes at the same key URI", async () => {
  const keyA = Buffer.alloc(16, 4),
    keyB = Buffer.alloc(16, 5),
    iv = Buffer.alloc(16);
  iv[15] = 1;
  const encrypt = (bytes: Buffer, key: Buffer) => {
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    return Buffer.concat([cipher.update(bytes), cipher.final()]);
  };
  const mapA = encrypt(initA, keyA),
    mapB = encrypt(initB, keyB),
    partA = encrypt(segA, keyA),
    partB = encrypt(segB, keyB);
  queues.set("/shared.key", [keyA, keyB]);
  queues.set("/shared-init.enc", [mapA, mapB]);
  objects.set("/shared-a.enc", partA);
  objects.set("/shared-b.enc", partB);
  const keyTag = '#EXT-X-KEY:METHOD=AES-128,URI="/shared.key",IV=0x1\n';
  const body = playlist(
    keyTag +
      entry("/shared-init.enc", "/shared-a.enc") +
      "#EXT-X-DISCONTINUITY\n" +
      keyTag +
      entry("/shared-init.enc", "/shared-b.enc"),
  );
  objects.set("/rotated-shared", body);
  const before = hits.length,
    result = await prepare("/rotated-shared");
  expect(await hashes(result.target)).toEqual([...redHashes, ...blueHashes]);
  expect(hits.slice(before).filter((p) => p === "/shared.key")).toHaveLength(2);
  expect(
    hits.slice(before).filter((p) => p === "/shared-init.enc"),
  ).toHaveLength(2);
  expect(result.acceptedBytes).toBe(
    Buffer.byteLength(body) +
      32 +
      mapA.length +
      mapB.length +
      partA.length +
      partB.length,
  );
});
it("downloads a repeated MAP once in an unchanged key scope", async () => {
  objects.set(
    "/repeated",
    playlist(
      entry("/a/init.mp4", "/a/one.m4s") + entry("/a/init.mp4", "/a/two.m4s"),
    ),
  );
  const before = hits.length,
    result = await prepare("/repeated");
  expect(await hashes(result.target)).toEqual([...redHashes, ...redHashes]);
  expect(hits.slice(before).filter((p) => p === "/a/init.mp4")).toHaveLength(1);
});
it("preserves a timeout during a later MAP read and removes partial files", async () => {
  objects.set(
    "/late-timeout",
    playlist(
      entry("/a/init.mp4", "/a/one.m4s") +
        "#EXT-X-DISCONTINUITY\n" +
        entry("/stall-later-init", "/b/one.m4s"),
    ),
  );
  const before = hits.length;
  await expect(
    prepare("/late-timeout", { timeoutMs: 2500 }),
  ).rejects.toMatchObject({ code: "SOURCE_TIMEOUT", permanent: false });
  expect(hits.slice(before)).toContain("/stall-later-init");
  expect((await readdir(dir)).filter((n) => n.startsWith(".remote-"))).toEqual(
    [],
  );
});
it("keeps aggregate byte admission across both MAP bodies and stops before an unaffordable second fragment", async () => {
  const body = playlist(
    entry("/a/init.mp4", "/a/one.m4s") +
      "#EXT-X-DISCONTINUITY\n" +
      entry("/b/init.mp4", "/b/one.m4s"),
  );
  objects.set("/map-byte-limit", body);
  const before = hits.length;
  await expect(
    prepare("/map-byte-limit", {
      maxBytes:
        Buffer.byteLength(body) + initA.length + segA.length + initB.length,
    }),
  ).rejects.toMatchObject({ code: "SOURCE_TOO_LARGE" });
  expect(hits.slice(before)).toContain("/b/init.mp4");
  expect(hits.slice(before)).not.toContain("/b/one.m4s");
  expect((await readdir(dir)).filter((n) => n.startsWith(".remote-"))).toEqual(
    [],
  );
});
it("never hands a disguised later MAP playlist to a network-capable decoder", async () => {
  objects.set(
    "/disguised-init",
    "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://media.example/must-not-fetch\n#EXT-X-ENDLIST\n",
  );
  objects.set(
    "/disguised-map",
    playlist(
      entry("/a/init.mp4", "/a/one.m4s") +
        "#EXT-X-DISCONTINUITY\n" +
        entry("/disguised-init", "/b/one.m4s"),
    ),
  );
  const before = hits.length;
  await expect(prepare("/disguised-map")).rejects.toThrow();
  expect(hits.slice(before)).not.toContain("/must-not-fetch");
  expect((await readdir(dir)).filter((n) => n.startsWith(".remote-"))).toEqual(
    [],
  );
});
it("keeps changed MAP contexts independent in selected video and separate audio", async () => {
  objects.set(
    "/master-video",
    playlist(
      entry("/a/init.mp4", "/a/one.m4s") +
        "#EXT-X-DISCONTINUITY\n" +
        entry("/b/init.mp4", "/b/one.m4s"),
    ),
  );
  const original = String(objects.get("/audio/index.m3u8"));
  let seen = 0;
  const body = original
    .split("\n")
    .filter((line) => !line.startsWith("#EXT-X-MAP:"))
    .map((line) => {
      if (!line || line.startsWith("#")) return line;
      const prefix =
        seen++ === 0
          ? '#EXT-X-MAP:URI="/audio/init.mp4"\n'
          : seen === 2
            ? '#EXT-X-MAP:URI="/audio/alias.mp4"\n'
            : "";
      return prefix + "/audio/" + line;
    })
    .join("\n");
  objects.set("/changed-audio", body);
  objects.set(
    "/master",
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,NAME="Owned",URI="/changed-audio"\n#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=96x64,AUDIO="a"\n/master-video\n',
  );
  const result = await prepare("/master");
  expect(await hashes(result.target)).toEqual([...redHashes, ...blueHashes]);
  expect(await probeSource(result.target)).toMatchObject({
    hasAudio: true,
    audioChannels: 1,
    hasVideo: true,
    width: 96,
    height: 64,
  });
  const segments = original
    .split("\n")
    .filter((line) => line && !line.startsWith("#"));
  const audioPath = join(dir, "owned-complete-audio.mp4");
  await writeFile(
    audioPath,
    Buffer.concat([
      Buffer.from(objects.get("/audio/init.mp4")!),
      ...segments.map((name) => Buffer.from(objects.get("/audio/" + name)!)),
    ]),
  );
  const packets = async (path: string) =>
    JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-count_packets",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=nb_read_packets",
        "-of",
        "json",
        path,
      ]),
    ).streams[0].nb_read_packets;
  expect(await packets(result.target)).toBe(await packets(audioPath));
});
