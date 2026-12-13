import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Mux from "@mux/ts";
const database = "instant_clips_" + randomUUID().replaceAll("-", ""),
  tenant = randomUUID(),
  asset = randomUUID(),
  textTrack = randomUUID(),
  audioTrack = randomUUID(),
  access = randomUUID(),
  secret = randomUUID(),
  publicId = randomBytes(24).toString("base64url"),
  signedId = randomBytes(24).toString("base64url"),
  previous = process.env.DATABASE_URL;
let admin: Pool,
  pool: Pool,
  created = false,
  dir: string,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  sdk: import("../packages/sdk/src/index.js").Orilla,
  mux: Mux,
  key: { id: string; private_key: string },
  files: string[],
  level: string,
  originalMaster: string,
  segmentPaths: string[];
const local = (url: string) => {
  const u = new URL(url, "http://fixture");
  return u.pathname + u.search;
};
const request = (url: string, options: any = {}) =>
  app.inject({ url: local(url), ...options });
const signed = async (
  params: Record<string, unknown> = {},
  audience: "video" | "storyboard" = "video",
) =>
  mux.jwt.signPlaybackId(signedId, {
    keyId: key.id,
    keySecret: key.private_key,
    type: audience,
    params: params as any,
  });
const media = (id = publicId, query = "") =>
  `/stream/${id}.m3u8${query ? "?" + query : ""}`;
const uris = (body: string) =>
  body.split("\n").filter((x) => x && !x.startsWith("#"));
async function image(url: string) {
  let busy = false,
    work = Promise.resolve();
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    work = pool
      .query(
        "SELECT id FROM image_cache WHERE asset_id=$1 AND status='preparing' AND processing_token IS NULL",
        [asset],
      )
      .then(async (r) => {
        for (const row of r.rows)
          await (
            await import("../apps/worker/src/jobs/images.js")
          ).processImage({
            data: { imageId: row.id },
            retryCount: 2,
            retryLimit: 2,
          } as any);
      })
      .finally(() => {
        busy = false;
      });
  }, 30);
  try {
    return await request(url);
  } finally {
    clearInterval(timer);
    await work;
  }
}
beforeAll(async () => {
  const runtime = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  admin = new Pool({
    connectionString: previous ?? runtime.DATABASE_URL,
    max: 1,
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(previous ?? runtime.DATABASE_URL);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Instant clip tests')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      access,
      createHash("sha256").update(secret).digest("hex"),
      tenant,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(secret).digest("hex"),
    tenant,
  ]);
  app = await (await import("../apps/api/src/app.js")).buildApp();
  const baseURL = await app.listen({ host: "127.0.0.1", port: 4321 });
  const { Orilla } = await import("../packages/sdk/src/index.js");
  sdk = new Orilla({ baseURL, tokenId: access, tokenSecret: secret });
  mux = new Mux({
    baseURL,
    tokenId: access,
    tokenSecret: secret,
    maxRetries: 0,
  });
  key = await sdk.signingKeys.create();
  dir = await mkdtemp(join(tmpdir(), "instant-clips-"));
  const { config } = await import("../packages/core/infrastructure/config.js"),
    { encodeVideo, runMediaProcess } = await import(
      "../packages/media/processing/encode.js"
    ),
    { uploadFile } = await import("../packages/core/infrastructure/storage.js");
  const source = join(dir, "source.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    ...["blue", "red", "lime"].flatMap((c) => [
      "-f",
      "lavfi",
      "-i",
      `color=c=${c}:s=160x90:r=24:d=6`,
    ]),
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-filter_complex",
    "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map",
    "[v]",
    "-map",
    "3:a",
    "-t",
    "18",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-c:a",
    "aac",
    source,
  ]);
  const out = await encodeVideo(source, join(dir, "hls"));
  files = out.files;
  level = files.find((f) => f.endsWith("/index.m3u8"))!.split("/")[0];
  segmentPaths = files
    .filter((f) => f.startsWith(level + "/") && f.endsWith(".m4s"))
    .sort();
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files,variants,duration,mux_managed) VALUES($1,$2,$3,'Instant clip','source.mp4','ready',$4,1,$5,$6,$7,$8,true)",
    [
      asset,
      tenant,
      randomUUID(),
      `assets/${asset}/source`,
      `assets/${asset}/hls`,
      JSON.stringify(files),
      JSON.stringify(out.variants),
      out.duration,
    ],
  );
  for (const f of files)
    await uploadFile(`assets/${asset}/hls/${f}`, join(out.directory, f));
  originalMaster = await readFile(join(out.directory, "master.m3u8"), "utf8");
  await uploadFile(`assets/${asset}/source`, source);
  await uploadFile(`assets/${asset}/static/highest.mp4`, source);
  for (const [id, policy] of [
    [publicId, "public"],
    [signedId, "signed"],
  ])
    await pool.query(
      "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,$3)",
      [id, asset, policy],
    );
  await pool.query(
    "INSERT INTO static_renditions(id,asset_id,resolution,name,status,output_prefix) VALUES($1,$2,'highest','highest.mp4','ready',$3)",
    [randomUUID(), asset, `assets/${asset}/static`],
  );
  const vtt = join(dir, "captions.vtt");
  await writeFile(
    vtt,
    "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n00:00:00.000 --> 00:00:05.000\nExcluded blue\n\n00:00:06.000 --> 00:00:11.000\nRed inside clip\n\n00:00:12.000 --> 00:00:17.000\nExcluded green\n",
  );
  await uploadFile(`assets/${asset}/text/track.vtt`, vtt);
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,status,output_prefix) VALUES($1,$2,'subtitles','es','Spanish','ready',$3)",
    [textTrack, asset, `assets/${asset}/text`],
  );
});
afterAll(async () => {
  try {
    await app?.close();
    if (pool) {
      await (
        await import("../packages/core/infrastructure/storage.js")
      ).deletePrefix(`assets/${asset}/`);
      await pool.end();
    }
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
it("public clip propagates bounds and decodes only the selected original segments without changing stored media or creating an asset", async () => {
  const master = await request(
    media(
      publicId,
      "asset_start_time=6.2&asset_end_time=11.9&max_resolution=1080p",
    ),
  );
  expect(master.statusCode, master.body).toBe(200);
  const child = uris(master.body)[0];
  expect(new URL(child).searchParams.get("asset_start_time")).toBe("6.2");
  expect(new URL(child).searchParams.has("max_resolution")).toBe(false);
  const playlist = await request(child);
  expect(playlist.statusCode, playlist.body).toBe(200);
  expect(playlist.body).toContain("#EXT-X-MEDIA-SEQUENCE:1");
  const segment = uris(playlist.body);
  expect(segment).toHaveLength(1);
  expect(segment[0]).toContain(segmentPaths[1]);
  const init = /URI="([^"]+)"/.exec(playlist.body)![1],
    bytes = Buffer.concat([
      (await request(init)).rawPayload,
      (await request(segment[0])).rawPayload,
    ]);
  const path = join(dir, "clip.mp4");
  await writeFile(path, bytes);
  const { probeSource, runMediaProcess } = await import(
      "../packages/media/processing/encode.js"
    ),
    { config } = await import("../packages/core/infrastructure/config.js");
  expect((await probeSource(path)).duration).toBeGreaterThan(5.9);
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-i",
    path,
    "-frames:v",
    "1",
    "-f",
    "null",
    "-",
  ]);
  const stored = await (
    await import("../packages/core/infrastructure/storage.js")
  ).s3.send(
    new (await import("@aws-sdk/client-s3")).GetObjectCommand({
      Bucket: config.bucket,
      Key: `assets/${asset}/hls/master.m3u8`,
    }),
  );
  expect(await stored.Body!.transformToString()).toBe(originalMaster);
  expect(
    (await pool.query("SELECT count(*)::int n FROM assets")).rows[0].n,
  ).toBe(1);
});
it("signed clip claims cannot be overridden or bypassed through outside segments, full static media or text", async () => {
  const token = await signed({ asset_start_time: 6.2, asset_end_time: 11.9 });
  expect((await request(media(signedId, "token=" + token))).statusCode).toBe(
    200,
  );
  expect(
    (await request(media(signedId, "token=" + token + "&asset_start_time=0")))
      .statusCode,
  ).toBe(400);
  expect(
    (await request(`/stream/${signedId}/${segmentPaths[0]}?token=${token}`))
      .statusCode,
  ).toBe(403);
  expect(
    (await request(`/stream/${signedId}/highest.mp4?token=${token}`))
      .statusCode,
  ).toBe(403);
  expect(
    (
      await request(`/stream/${signedId}/${segmentPaths[1]}?token=${token}`, {
        headers: { range: "bytes=0-7" },
      })
    ).statusCode,
  ).toBe(206);
  const caption = await request(
    `/stream/${signedId}/text/${textTrack}.vtt?token=${token}`,
  );
  expect(caption.statusCode).toBe(200);
  expect(caption.body).toContain("Red inside clip");
  expect(caption.body).not.toContain("Excluded");
  expect(caption.body).toContain("00:00:00.000 --> 00:00:05.000");
  expect(caption.body).toContain("MPEGTS:540000");
});
it("validates public/signed bounds and descriptor URLs keep the same interval for captions and storyboard", async () => {
  for (const query of [
    "asset_end_time=0",
    "asset_start_time=18",
    "asset_start_time=12&asset_end_time=6",
    "asset_start_time=-1",
    "asset_start_time=6&asset_start_time=8",
  ])
    expect((await request(media(publicId, query))).statusCode).toBe(400);
  const response = await request(
    `/playback/${publicId}?asset_start_time=6.2&asset_end_time=11.9`,
  );
  expect(response.statusCode, response.body).toBe(200);
  const d = response.json();
  expect(new URL(d.storyboardUrl).searchParams.get("asset_start_time")).toBe(
    "6.2",
  );
  expect(new URL(d.textTracks[0].url).searchParams.get("asset_end_time")).toBe(
    "11.9",
  );
  expect(d.clip).toMatchObject({ start: 6, end: 12 });
});
it("storyboard signed/public metadata, VTT and image share the same clip and actual red frames", async () => {
  const metadata = await image(
    `/image/${publicId}/storyboard.json?asset_start_time=6.2&asset_end_time=11.9`,
  );
  expect(metadata.statusCode, metadata.body).toBe(200);
  const data = metadata.json();
  expect(data.duration).toBe(6);
  expect(data.tiles[0].start).toBe(0);
  expect(new URL(data.url).searchParams.get("asset_start_time")).toBe("6.2");
  const tile = await image(data.url);
  expect(tile.statusCode).toBe(200);
  const tilePath = join(dir, "storyboard.jpg");
  await writeFile(tilePath, tile.rawPayload);
  const { execFile } = await import("node:child_process"),
    { promisify } = await import("node:util"),
    { config } = await import("../packages/core/infrastructure/config.js");
  const { stdout } = await promisify(execFile)(
    config.ffmpeg,
    [
      "-v",
      "error",
      "-i",
      tilePath,
      "-vf",
      "format=rgb24,crop=1:1:80:45",
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer" },
  );
  expect(stdout[0]).toBeGreaterThan(180);
  expect(stdout[1]).toBeLessThan(70);
  const token = await signed(
    { asset_start_time: 6.2, asset_end_time: 11.9 },
    "storyboard",
  );
  const vtt = await image(`/image/${signedId}/storyboard.vtt?token=${token}`);
  expect(vtt.statusCode, vtt.body).toBe(200);
  expect(vtt.body).toContain("00:00:00.000");
  expect(vtt.body).not.toContain("00:00:18.000");
  const { signPlaybackToken } = await import("../packages/sdk/src/index.js");
  await expect(
    signPlaybackToken(signedId, key, {
      audience: "s",
      playbackModifiers: { assetStartTime: 6.2, assetEndTime: 11.9 },
    }),
  ).resolves.toBeTypeOf("string");
  await expect(
    signPlaybackToken(signedId, key, {
      audience: "s",
      playbackModifiers: { maxResolution: "360p" },
    }),
  ).rejects.toThrow();
});
it("rechecks clip-token key revocation after selected segment storage returns", async () => {
  const extra = await sdk.signingKeys.create(),
    token = await mux.jwt.signPlaybackId(signedId, {
      keyId: extra.id,
      keySecret: extra.private_key,
      params: { asset_start_time: 6.2, asset_end_time: 11.9 } as any,
    }),
    { s3 } = await import("../packages/core/infrastructure/storage.js");
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r)),
    original = s3.send.bind(s3);
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: any,
    ...args: any[]
  ) => {
    if (
      command.constructor.name === "GetObjectCommand" &&
      command.input.Key === `assets/${asset}/hls/${segmentPaths[1]}`
    ) {
      entered();
      await gate;
    }
    return (original as any)(command, ...args);
  }) as any);
  const pending = request(
    `/stream/${signedId}/${segmentPaths[1]}?token=${token}`,
  ).then((r) => r);
  try {
    await Promise.race([
      started,
      pending.then((r) => {
        throw Error("Returned before storage gate: " + r.statusCode);
      }),
    ]);
    await sdk.signingKeys.delete(extra.id);
    release();
    expect((await pending).statusCode).toBe(401);
  } finally {
    release();
    await pending;
    spy.mockRestore();
  }
});

it("keeps tiny decimal bounds valid through public SDK URLs, child playlists and iframe descriptors", async () => {
  const master = await request(
    sdk.media.hlsURL(publicId, undefined, {
      assetStartTime: 1e-7,
      assetEndTime: 6,
    }),
  );
  expect(master.statusCode, master.body).toBe(200);
  const child = uris(master.body)[0];
  expect(new URL(child).searchParams.get("asset_start_time")).toBe("0.0000001");
  expect((await request(child)).statusCode).toBe(200);
  const embed = new URL(
    sdk.media.embedURL(publicId, undefined, {
      assetStartTime: 1e-7,
      assetEndTime: 6,
    }),
  );
  const d = await request("/playback/" + publicId + embed.search);
  expect(d.statusCode, d.body).toBe(200);
  expect(new URL(d.json().url).searchParams.get("asset_start_time")).toBe(
    "0.0000001",
  );
  expect((await request(d.json().url)).statusCode).toBe(200);
  expect(
    new URL(d.json().storyboardUrl).searchParams.get("asset_start_time"),
  ).toBe("0.0000001");
  expect(
    new URL(d.json().textTracks[0].url).searchParams.get("asset_start_time"),
  ).toBe("0.0000001");
});
it("native temporary clip grants scope media, text and previews without publishing or accepting overrides", async () => {
  const headers = { authorization: "Bearer " + secret };
  const minted = await app.inject({
    method: "POST",
    url: `/v1/assets/${asset}/playback`,
    headers,
    payload: { asset_start_time: 6.2, asset_end_time: 11.9 },
  });
  expect(minted.statusCode, minted.body).toBe(200);
  const d = minted.json();
  expect(d.clip).toEqual({ start: 6, end: 12 });
  expect(d.fallbackPosterUrl).toBeUndefined();
  const id = (
    await pool.query("SELECT playback_id FROM assets WHERE id=$1", [asset])
  ).rows[0].playback_id;
  const token = new URL(d.embedUrl).searchParams.get("native-token")!,
    base = `/media/${id}/1`,
    q = "?token=" + encodeURIComponent(token);
  const descriptor = await request(
    `/playback/${id}?native-token=${encodeURIComponent(token)}`,
  );
  expect(descriptor.statusCode, descriptor.body).toBe(200);
  expect(descriptor.json().clip).toEqual(d.clip);
  expect(descriptor.body).not.toContain("source_key");
  const master = await request(d.url);
  expect(master.statusCode, master.body).toBe(200);
  const playlist = await request(uris(master.body)[0]);
  expect(uris(playlist.body)).toHaveLength(1);
  expect((await request(uris(playlist.body)[0])).statusCode).toBe(200);
  for (const path of [segmentPaths[0], "highest.mp4", "poster.jpg"])
    expect((await request(base + "/" + path + q)).statusCode, path).toBe(403);
  expect((await request(d.url + "&asset_start_time=0")).statusCode).toBe(400);
  expect(
    (await request(d.storyboardUrl + "&asset_end_time=18")).statusCode,
  ).toBe(400);
  expect(
    (await request(base + "/images/thumbnail.jpg" + q + "&time=0")).statusCode,
  ).toBe(403);
  const text = await request(d.textTracks[0].url);
  expect(text.statusCode).toBe(200);
  expect(text.body).toContain("Red inside clip");
  expect(text.body).not.toContain("Excluded");
  const board = await image(d.storyboardUrl);
  expect(board.statusCode, board.body).toBe(200);
  expect(board.json().duration).toBe(6);
  expect((await image(board.json().url)).statusCode).toBe(200);
  const thumb = await image(d.posterUrl);
  expect(thumb.statusCode, thumb.body).toBe(200);
  for (const body of [
    { asset_end_time: 0 },
    { asset_start_time: 18 },
    { asset_start_time: 12, asset_end_time: 6 },
    { asset_start_time: "6" },
    { asset_start_time: 6, other: true },
  ])
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/assets/${asset}/playback`,
          headers,
          payload: body,
        })
      ).statusCode,
      JSON.stringify(body),
    ).toBe(400);
  expect(
    (await pool.query("SELECT count(*)::int n FROM assets")).rows[0].n,
  ).toBe(1);
  expect(
    (await pool.query("SELECT count(*)::int n FROM playback_ids")).rows[0].n,
  ).toBe(2);
});
it("does not mint native clips after generation changes during anchor read", async () => {
  const { s3 } = await import("../packages/core/infrastructure/storage.js"),
    original = s3.send.bind(s3);
  let intercepted = false;
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: any,
    ...args: any[]
  ) => {
    const result = await (original as any)(command, ...args);
    if (
      !intercepted &&
      command.constructor.name === "GetObjectCommand" &&
      command.input.Key === `assets/${asset}/hls/${level}/index.m3u8`
    ) {
      intercepted = true;
      await pool.query("UPDATE assets SET generation=2 WHERE id=$1", [asset]);
    }
    return result;
  }) as any);
  try {
    const r = await app.inject({
      method: "POST",
      url: `/v1/assets/${asset}/playback`,
      headers: { authorization: "Bearer " + secret },
      payload: { asset_start_time: 6.2, asset_end_time: 11.9 },
    });
    expect(r.statusCode, r.body).toBe(404);
    expect(intercepted).toBe(true);
  } finally {
    spy.mockRestore();
    await pool.query("UPDATE assets SET generation=1 WHERE id=$1", [asset]);
  }
});

it("keeps native storyboard metadata/image valid when the final HLS segment pads beyond the7200s source limit", async () => {
  const { runMediaProcess, probeSource } = await import(
      "../packages/media/processing/encode.js"
    ),
    { config } = await import("../packages/core/infrastructure/config.js"),
    { uploadFile } = await import("../packages/core/infrastructure/storage.js");
  const source = join(dir, "sparse-boundary.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=160x90:r=2:d=1.5",
    "-vf",
    "setpts=if(eq(N\\,0)\\,0\\,if(eq(N\\,1)\\,7194.5/TB\\,7199.5/TB))",
    "-fps_mode",
    "vfr",
    "-c:v",
    "libx264",
    "-g",
    "1",
    "-threads",
    "1",
    source,
  ]);
  expect((await probeSource(source)).duration).toBe(7200);
  await uploadFile(`assets/${asset}/boundary/source`, source);
  const anchor = join(dir, "boundary.m3u8");
  await writeFile(
    anchor,
    `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:7195\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:7194.5,\n${segmentPaths[0].split("/").at(-1)}\n#EXTINF:6,\n${segmentPaths[1].split("/").at(-1)}\n#EXT-X-ENDLIST\n`,
  );
  const previous = (
    await pool.query("SELECT duration,source_key FROM assets WHERE id=$1", [
      asset,
    ])
  ).rows[0];
  await uploadFile(`assets/${asset}/hls/${level}/index.m3u8`, anchor);
  await pool.query(
    "UPDATE assets SET duration=7200,source_key=$2 WHERE id=$1",
    [asset, `assets/${asset}/boundary/source`],
  );
  try {
    const r = await app.inject({
      method: "POST",
      url: `/v1/assets/${asset}/playback`,
      headers: { authorization: "Bearer " + secret },
      payload: { asset_start_time: 7199.9, asset_end_time: 7200 },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().clip).toEqual({ start: 7194.5, end: 7200.5 });
    const metadata = await image(r.json().storyboardUrl);
    expect(metadata.statusCode, metadata.body).toBe(200);
    expect(metadata.json().duration).toBe(5.5);
    const picture = await image(metadata.json().url);
    expect(picture.statusCode, picture.body).toBe(200);
    const publicPlayback = await request(
      `/playback/${publicId}?asset_start_time=7199.9&asset_end_time=7200`,
    );
    expect(publicPlayback.statusCode, publicPlayback.body).toBe(200);
    expect((await request(publicPlayback.json().url)).statusCode).toBe(200);
  } finally {
    await uploadFile(
      `assets/${asset}/hls/${level}/index.m3u8`,
      join(dir, "hls", level, "index.m3u8"),
    );
    await pool.query(
      "UPDATE assets SET duration=$2,source_key=$3 WHERE id=$1",
      [asset, previous.duration, previous.source_key],
    );
  }
});

it("real Chromium iframe plays/seeks the clipped red video with rebased captions and finite duration", async () => {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_PATH ?? chromium.executablePath(),
  });
  try {
    const descriptor = (
      await request(
        `/playback/${publicId}?asset_start_time=6.2&asset_end_time=11.9`,
      )
    ).json();
    await image(descriptor.posterUrl);
    const page = await browser.newPage();
    const url = new URL(
      sdk.media.embedURL(publicId, undefined, {
        assetStartTime: 6.2,
        assetEndTime: 11.9,
      }),
    );
    url.searchParams.set("muted", "true");
    await page.goto(url.href);
    await page.waitForFunction(
      () => {
        const v = document.querySelector("video");
        return !!v && v.readyState >= 2 && v.duration > 5 && v.duration < 6.3;
      },
      {},
      { timeout: 15000 },
    );
    await page.locator("video").evaluate(async (node) => {
      const v = node as HTMLVideoElement;
      v.muted = true;
      for (const t of Array.from(v.textTracks)) t.mode = "showing";
      await v.play();
    });
    await page.waitForFunction(
      () => document.querySelector("video")!.currentTime > 0.5,
    );
    const state = await page.locator("video").evaluate((node) => {
      const v = node as HTMLVideoElement;
      const c = document.createElement("canvas");
      c.width = 160;
      c.height = 90;
      const x = c.getContext("2d")!;
      x.drawImage(v, 0, 0, 160, 90);
      return {
        duration: v.duration,
        pixel: [...x.getImageData(80, 45, 1, 1).data],
        cues: Array.from(v.textTracks).flatMap((t) =>
          Array.from(t.cues ?? []).map((c) => (c as VTTCue).text),
        ),
      };
    });
    expect(state.pixel[0]).toBeGreaterThan(180);
    expect(state.pixel[1]).toBeLessThan(70);
    expect(state.cues).toContain("Red inside clip");
    expect(state.cues.join()).not.toContain("Excluded");
    await page.locator("video").evaluate((node) => {
      const v = node as HTMLVideoElement;
      v.currentTime = 4;
    });
    await page.waitForFunction(
      () => document.querySelector("video")!.currentTime >= 4,
    );
  } finally {
    await browser.close();
  }
}, 30000);
it("nested audio and presentation resources retain the original clip scope", async () => {
  const { encodeAudioHls } = await import(
      "../packages/media/audio/audio-hls.js"
    ),
    { uploadFile } = await import("../packages/core/infrastructure/storage.js");
  const audio = await encodeAudioHls(
    { duration: 18, audioChannels: 1 },
    join(dir, "source.mp4"),
    join(dir, "audio"),
  );
  for (const f of audio.files)
    await uploadFile(
      `assets/${asset}/alternate/${f}`,
      join(audio.directory, f),
    );
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,track_type,text_type,language_code,name,status,output_prefix,output_files,audio_channels) VALUES($1,$2,'audio',NULL,'en','English','ready',$3,$4,1)",
    [
      audioTrack,
      asset,
      `assets/${asset}/alternate`,
      JSON.stringify(audio.files),
    ],
  );
  for (const f of files)
    await uploadFile(`assets/${asset}/presentation/${f}`, join(dir, "hls", f));
  await pool.query(
    "INSERT INTO audio_presentations(asset_id,asset_generation,status,output_prefix,output_files) VALUES($1,1,'ready',$2,$3)",
    [asset, `assets/${asset}/presentation`, JSON.stringify(files)],
  );
  const token = await signed({ asset_start_time: 6.2, asset_end_time: 11.9 });
  for (const path of [
    `/stream/${signedId}/audio/${audioTrack}/index.m3u8?token=${token}`,
    `/stream/${signedId}/presentation/${level}/index.m3u8?token=${token}`,
  ]) {
    const r = await request(path);
    expect(r.statusCode, r.body).toBe(200);
    expect(uris(r.body)).toHaveLength(1);
    expect((await request(/URI="([^"]+)"/.exec(r.body)![1])).statusCode).toBe(
      200,
    );
  }
  const firstAudio = audio.files
    .find((f) => f.startsWith("audio/") && f.endsWith(".m4s"))!
    .slice(6);
  expect(
    (
      await request(
        `/stream/${signedId}/audio/${audioTrack}/${firstAudio}?token=${token}`,
      )
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await request(
        `/stream/${signedId}/presentation/${segmentPaths[0]}?token=${token}`,
      )
    ).statusCode,
  ).toBe(403);
});
