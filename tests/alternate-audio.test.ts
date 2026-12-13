import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, request as httpRequest } from "node:http";
import Mux from "@mux/ts";
import type { JobWithMetadata } from "pg-boss";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  s3,
  uploadFile,
  deletePrefix,
  downloadObject,
} from "../packages/core/infrastructure/storage.js";
import {
  runMediaProcess,
  encodeVideo,
} from "../packages/media/processing/encode.js";
import { createSourceDownloader } from "../packages/media/processing/ingest.js";
import {
  processTrack,
  processTrackCleanup,
  type TrackJob,
} from "../apps/worker/src/jobs/tracks.js";
import { Orilla } from "../packages/sdk/src/index.js";
import { processEncoding, processCleanup } from "../apps/worker/src/index.js";
const faults = vi.hoisted(() => ({ rollbackClip: false }));
vi.mock("../packages/core/infrastructure/db.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../packages/core/infrastructure/db.js")
    >();
  return {
    ...actual,
    transaction: async <T>(fn: Parameters<typeof actual.transaction<T>>[0]) =>
      actual.transaction(async (db) => {
        const result = await fn(db);
        if (
          faults.rollbackClip &&
          result &&
          typeof result === "object" &&
          "source_asset_id" in result &&
          result.source_asset_id
        ) {
          faults.rollbackClip = false;
          throw Error("Forced clip transaction rollback");
        }
        return result;
      }),
  };
});
const app = await buildApp(),
  tenant = randomUUID(),
  access = randomUUID(),
  secret = randomBytes(24).toString("hex");
const assets: string[] = [],
  primary = randomUUID();
let dir: string,
  audio: Buffer,
  sdk: Mux,
  own: Orilla,
  port: number,
  baseURL: string,
  output: Awaited<ReturnType<typeof encodeVideo>>;
const server = createServer((req, res) => {
  res.end(req.url?.includes("bad") ? "not audio" : audio);
});
const downloader = createSourceDownloader({
  resolve: async () => [{ address: "93.184.216.34", family: 4 }],
  open: (url, options, cb) =>
    httpRequest(
      new URL(url.pathname, `http://127.0.0.1:${port}`),
      { ...options, lookup: undefined },
      cb,
    ),
});
const job = (trackId: string, generation = 1) =>
  ({
    data: { trackId, generation },
    retryCount: 0,
    retryLimit: 2,
  }) as JobWithMetadata<TrackJob>;
const input = (
  name = "Español",
  url = "https://audio.example/voice.wav?private-source",
) => ({ type: "audio" as const, language_code: "es", name, url });
async function audioLoudness(trackId: string) {
  const row = (
      await pool.query(
        "SELECT output_prefix,output_files FROM text_tracks WHERE id=$1",
        [trackId],
      )
    ).rows[0],
    folder = join(dir, "decoded-" + trackId);
  await mkdir(join(folder, "audio"), { recursive: true });
  for (const file of row.output_files)
    await downloadObject(row.output_prefix + "/" + file, join(folder, file));
  return JSON.parse(
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-nostdin",
      "-protocol_whitelist",
      "file,crypto,data",
      "-i",
      join(folder, "audio/index.m3u8"),
      "-af",
      "loudnorm=I=-24:TP=-2:LRA=11:print_format=json:stats_file=-",
      "-f",
      "null",
      "-",
    ]),
  );
}
async function asset() {
  const id = randomUUID(),
    playback = randomBytes(24).toString("base64url");
  assets.push(id);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files,variants,duration,mux_managed,media_tracks,input_info) VALUES($1,$2,$3,'Audio alternatives','video.mp4','ready',$4,1,$5,$6,$7,$8,true,$9,'[{\"settings\":{}}]')",
    [
      id,
      tenant,
      randomUUID(),
      `assets/${id}/source`,
      `assets/${id}/hls`,
      JSON.stringify(output.files),
      JSON.stringify(output.variants),
      output.duration,
      JSON.stringify([
        {
          id: primary,
          type: "audio",
          primary: true,
          status: "ready",
          max_channels: 1,
          duration: output.duration,
          language_code: "en",
          name: "English",
        },
      ]),
    ],
  );
  await uploadFile(`assets/${id}/source`, join(dir, "video.mp4"));
  await pool.query(
    "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,'public')",
    [playback, id],
  );
  for (const f of output.files)
    await uploadFile(`assets/${id}/hls/${f}`, join(output.directory, f));
  return { id, playback };
}
beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Alternate audio tests",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      access,
      hashSecret(secret),
      tenant,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(secret).digest("hex"),
    tenant,
  ]);
  baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  sdk = new Mux({
    baseURL,
    tokenId: access,
    tokenSecret: secret,
    maxRetries: 0,
  });
  own = new Orilla({ baseURL, tokenId: access, tokenSecret: secret });
  dir = await mkdtemp(join(tmpdir(), "alternate-audio-api-"));
  const video = join(dir, "video.mp4"),
    wav = join(dir, "voice.wav");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=24",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-c:a",
    "aac",
    video,
  ]);
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=880:sample_rate=48000",
    "-t",
    "1",
    "-c:a",
    "pcm_s16le",
    wav,
  ]);
  audio = await readFile(wav);
  output = await encodeVideo(video, join(dir, "hls"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
}, 60000);
afterAll(async () => {
  for (const id of assets) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(
      `DELETE FROM ${table} WHERE asset_id IN (SELECT id FROM assets WHERE tenant_id=$1)`,
      [tenant],
    );
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await app.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  if (dir) await rm(dir, { recursive: true, force: true });
});
it("creates and processes real audio independently, retaining original bytes and typed events", async () => {
  const a = await asset(),
    track = await sdk.video.assets.createTrack(a.id, input());
  expect(track).toMatchObject({
    type: "audio",
    primary: false,
    status: "preparing",
    name: "Español",
  });
  expect(JSON.stringify(track)).not.toContain("private-source");
  await processTrack(job(track.id!), downloader);
  const ready = (await sdk.video.assets.retrieve(a.id)).tracks!.find(
    (t) => t.id === track.id,
  )!;
  expect(ready).toMatchObject({
    status: "ready",
    type: "audio",
    max_channels: 1,
    duration: 2,
  });
  const state = (
    await pool.query("SELECT * FROM text_tracks WHERE id=$1", [track.id])
  ).rows[0];
  expect(state.source_url).toBeNull();
  expect(state.source_key).toBeTruthy();
  const { GetObjectCommand } = await import("@aws-sdk/client-s3");
  expect(
    Buffer.from(
      await (
        await s3.send(
          new GetObjectCommand({
            Bucket: config.bucket,
            Key: state.source_key,
          }),
        )
      ).Body!.transformToByteArray(),
    ),
  ).toEqual(audio);
  const events = (
    await pool.query(
      "SELECT type,payload FROM webhook_events WHERE payload->'data'->>'id'=$1 ORDER BY created_at,id",
      [track.id],
    )
  ).rows;
  expect(events.map((e) => e.type).sort()).toEqual([
    "video.asset.track.created",
    "video.asset.track.ready",
  ]);
  expect(JSON.stringify(events)).not.toContain("private-source");
  expect(
    (await own.assets.inputInfo(a.id)).some(
      (i) =>
        i.settings?.type === "audio" &&
        i.file?.tracks?.some((t) => t.type === "audio" && t.channels === 1),
    ),
  ).toBe(true);
  const master = await app.inject(
    `/stream/${a.playback}.m3u8?max_resolution=360p`,
  );
  expect(master.statusCode).toBe(200);
  expect(master.body).toContain("TYPE=AUDIO");
  expect(master.body).toContain('NAME="Español"');
  const playlist = await app.inject(
    `/stream/${a.playback}/audio/${track.id}/index.m3u8`,
  );
  expect(playlist.statusCode).toBe(200);
  const init = /URI="([^"]+)"/.exec(playlist.body)![1],
    path = new URL(init);
  expect(
    (await app.inject({ url: path.pathname, headers: { range: "bytes=0-15" } }))
      .statusCode,
  ).toBe(206);
});
it("updates primary and alternate metadata, protects primary deletion and revokes deleted audio", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  await processTrack(job(track.id), downloader);
  expect(
    await own.assets.updateTrack(a.id, primary, {
      language_code: "en-GB",
      name: "Original English",
    }),
  ).toMatchObject({
    id: primary,
    type: "audio",
    primary: true,
    language_code: "en-GB",
  });
  await expect(own.assets.deleteTrack(a.id, primary)).rejects.toMatchObject({
    status: 400,
  });
  expect(
    await own.assets.updateTrack(a.id, track.id, {
      name: "Spanish commentary",
    }),
  ).toMatchObject({ name: "Spanish commentary" });
  await own.assets.deleteTrack(a.id, track.id);
  expect(
    (await app.inject(`/stream/${a.playback}/audio/${track.id}/index.m3u8`))
      .statusCode,
  ).toBe(404);
  expect((await app.inject(`/stream/${a.playback}.m3u8`)).statusCode).toBe(200);
  const generation = (
    await pool.query("SELECT generation FROM text_tracks WHERE id=$1", [
      track.id,
    ])
  ).rows[0].generation;
  await processTrackCleanup(job(track.id, generation));
  expect(
    (
      await pool.query(
        "SELECT status,source_key FROM text_tracks WHERE id=$1",
        [track.id],
      )
    ).rows[0],
  ).toMatchObject({ status: "deleted", source_key: null });
});
it("names are unique within their media group and quota is atomic", async () => {
  const a = await asset();
  await own.assets.createTrack(a.id, input("Shared"));
  await expect(
    own.assets.createTrack(a.id, input("Shared")),
  ).rejects.toMatchObject({ status: 400 });
  expect(
    await own.assets.createTrack(a.id, {
      type: "text",
      text_type: "subtitles",
      url: "https://captions.example/track.vtt",
      language_code: "es",
      name: "Shared",
    }),
  ).toMatchObject({ type: "text" });
  await expect(
    own.assets.createTrack(a.id, input("English")),
  ).rejects.toMatchObject({ status: 400 });
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) =>
      own.assets.createTrack(a.id, input("Track " + i)),
    ),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(9);
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
});
it("failed audio processing emits an independent error while parent and primary HLS stay ready", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(
      a.id,
      input("Bad", "https://audio.example/bad"),
    );
  await processTrack(job(track.id), downloader);
  const current = await own.assets.retrieve(a.id);
  expect(current.status).toBe("ready");
  expect(current.tracks!.find((t) => t.id === track.id)?.status).toBe(
    "errored",
  );
  expect((await app.inject(`/stream/${a.playback}.m3u8`)).body).not.toContain(
    "/audio/",
  );
});
it("audio requests reject text-only fields and raw scalar coercion", async () => {
  const a = await asset(),
    headers = {
      authorization:
        "Basic " + Buffer.from(access + ":" + secret).toString("base64"),
    };
  for (const patch of [
    { closed_captions: true },
    { text_type: "subtitles" },
    { language_code: false },
    { name: null },
    { language_code: "bad_tag" },
  ])
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/video/v1/assets/${a.id}/tracks`,
          headers,
          payload: { ...input(), ...patch },
        })
      ).statusCode,
    ).toBe(400);
  await expect(
    own.assets.updateTrack(a.id, primary, { closed_captions: true }),
  ).rejects.toMatchObject({ status: 400 });
});
it("audio delivery rechecks track deletion after storage completes", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  await processTrack(job(track.id), downloader);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    }),
    original = s3.send.bind(s3);
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const c = command as {
      constructor: { name: string };
      input: { Key?: string };
    };
    if (
      c.constructor.name === "GetObjectCommand" &&
      c.input.Key?.endsWith("/audio/init.mp4")
    ) {
      entered();
      await gate;
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
  }) as typeof s3.send);
  const pending = app
    .inject(`/stream/${a.playback}/audio/${track.id}/init.mp4`)
    .then((r) => r);
  try {
    await Promise.race([
      started,
      pending.then((r) => {
        throw Error("Storage not reached: " + r.statusCode);
      }),
    ]);
    await own.assets.deleteTrack(a.id, track.id);
    release();
    expect((await pending).statusCode).toBe(404);
  } finally {
    release();
    await pending;
    spy.mockRestore();
  }
});
it("canonicalizes primary audio metadata from URL imports and direct upload settings", async () => {
  const imported = await sdk.video.assets.create({
    inputs: [
      { url: "https://audio.example/voice.wav", language_code: "es-mx" },
    ],
  });
  assets.push(imported.id);
  await processEncoding(
    {
      data: { assetId: imported.id, generation: 1 },
      retryCount: 0,
      retryLimit: 2,
    } as JobWithMetadata<{ assetId: string; generation: number }>,
    downloader,
  );
  expect(
    (await own.assets.retrieve(imported.id)).tracks?.find(
      (t) => t.type === "audio" && t.primary,
    ),
  ).toMatchObject({ language_code: "es-MX", name: "Mexican Spanish" });
  const upload = await sdk.video.uploads.create({
    cors_origin: "*",
    new_asset_settings: { inputs: [{ language_code: "fr", name: "Français" }] },
  });
  const capability = new URL(upload.url!);
  const result = await app.inject({
    method: "PUT",
    url: capability.pathname + capability.search,
    headers: { "content-type": "application/octet-stream" },
    payload: audio,
  });
  expect(result.statusCode).toBe(200);
  const id = (await own.uploads.retrieve(upload.id)).asset_id!;
  assets.push(id);
  await processEncoding({
    data: { assetId: id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ assetId: string; generation: number }>);
  expect(
    (await own.assets.retrieve(id)).tracks?.find(
      (t) => t.type === "audio" && t.primary,
    ),
  ).toMatchObject({ language_code: "fr", name: "Français" });
});
it.each(["import", "upload", "patch"])(
  "rejects raw primary metadata coercion for %s",
  async (mode) => {
    const headers = {
      authorization:
        "Basic " + Buffer.from(access + ":" + secret).toString("base64"),
    };
    const a = mode === "patch" ? await asset() : undefined;
    const response = await app.inject({
      method: mode === "patch" ? "PATCH" : "POST",
      url:
        mode === "patch"
          ? `/video/v1/assets/${a!.id}/tracks/${primary}`
          : mode === "upload"
            ? "/video/v1/uploads"
            : "/video/v1/assets",
      headers,
      payload:
        mode === "patch"
          ? { name: false }
          : mode === "upload"
            ? {
                cors_origin: "*",
                new_asset_settings: { inputs: [{ language_code: false }] },
              }
            : {
                inputs: [
                  {
                    url: "https://audio.example/voice.wav",
                    language_code: false,
                  },
                ],
              },
    });
    if (mode === "import" && response.statusCode === 201)
      assets.push(response.json().data.id);
    expect(response.statusCode).toBe(400);
  },
);
it("keeps audio writes behind environment ownership and write scopes", async () => {
  const a = await asset(),
    foreign = randomUUID(),
    foreignAccess = randomUUID(),
    readAccess = randomUUID();
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    foreign,
    "Alternate audio foreign test",
  ]);
  try {
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4),($5,$2,$6,$7)",
      [
        foreignAccess,
        hashSecret(secret),
        foreign,
        ["video:read", "video:write"],
        readAccess,
        tenant,
        ["video:read"],
      ],
    );
    const other = new Orilla({
        baseURL,
        tokenId: foreignAccess,
        tokenSecret: secret,
      }),
      reader = new Orilla({
        baseURL,
        tokenId: readAccess,
        tokenSecret: secret,
      });
    await expect(other.assets.createTrack(a.id, input())).rejects.toMatchObject(
      { status: 404 },
    );
    await expect(
      other.assets.updateTrack(a.id, primary, { name: "Other" }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      reader.assets.createTrack(a.id, input()),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      reader.assets.deleteTrack(a.id, primary),
    ).rejects.toMatchObject({ status: 403 });
  } finally {
    await pool.query("DELETE FROM tenants WHERE id=$1", [foreign]);
  }
});
it("clips own alternate audio before parent cleanup can remove the frozen source", async () => {
  const parent = await asset(),
    track = await own.assets.createTrack(parent.id, input());
  await processTrack(job(track.id), downloader);
  const child = await own.assets.create({
    inputs: [
      { url: `mux://assets/${parent.id}`, start_time: 0.5, end_time: 1.5 },
    ],
    playback_policies: ["public"],
  });
  assets.push(child.id);
  const childTrack = child.tracks!.find(
    (t) => t.type === "audio" && !t.primary,
  )!;
  expect(childTrack).toMatchObject({ name: "Español", status: "preparing" });
  const snapshot = (
    await pool.query(
      "SELECT source_track_id,clip_start_time,source_key FROM text_tracks WHERE id=$1",
      [childTrack.id],
    )
  ).rows[0];
  expect(snapshot.source_track_id).toBe(track.id);
  expect(snapshot.clip_start_time).toBe(0.5);
  await processEncoding({
    data: { assetId: child.id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ assetId: string; generation: number }>);
  await own.assets.delete(parent.id);
  const generation = (
    await pool.query("SELECT generation FROM assets WHERE id=$1", [parent.id])
  ).rows[0].generation;
  await expect(
    processCleanup({
      data: { assetId: parent.id, generation },
    } as JobWithMetadata<{ assetId: string; generation: number }>),
  ).rejects.toThrow(/audio.*materializ/i);
  await processTrack(job(childTrack.id), downloader);
  const materialized = (
    await pool.query(
      "SELECT source_track_id,source_key FROM text_tracks WHERE id=$1",
      [childTrack.id],
    )
  ).rows[0];
  expect(materialized.source_track_id).toBeNull();
  expect(materialized.source_key.startsWith(`assets/${child.id}/`)).toBe(true);
  await processCleanup({
    data: { assetId: parent.id, generation },
  } as JobWithMetadata<{ assetId: string; generation: number }>);
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [parent.id]))
      .rows[0].status,
  ).toBe("deleted");
  expect(
    (await own.assets.retrieve(child.id)).tracks!.find(
      (t) => t.id === childTrack.id,
    )?.status,
  ).toBe("ready");
  const playback = child.playback_ids![0].id;
  expect(
    (await app.inject(`/stream/${playback}/audio/${childTrack.id}/index.m3u8`))
      .statusCode,
  ).toBe(200);
  const nested = await own.assets.create({
    inputs: [{ url: `mux://assets/${child.id}`, start_time: 0.5, end_time: 1 }],
    playback_policies: ["public"],
  });
  assets.push(nested.id);
  const nestedTrack = nested.tracks!.find(
    (t) => t.type === "audio" && !t.primary,
  )!;
  expect(
    (
      await pool.query("SELECT clip_start_time FROM text_tracks WHERE id=$1", [
        nestedTrack.id,
      ])
    ).rows[0].clip_start_time,
  ).toBe(1);
  await processEncoding({
    data: { assetId: nested.id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ assetId: string; generation: number }>);
  await processTrack(job(nestedTrack.id), downloader);
  expect((await audioLoudness(nestedTrack.id)).input_i).toBe("-inf");
});
it("inherits asset normalization while retaining the unmodified alternate original", async () => {
  const a = await asset();
  await pool.query("UPDATE assets SET compat_settings=$2 WHERE id=$1", [
    a.id,
    JSON.stringify({ normalize_audio: true }),
  ]);
  const track = await own.assets.createTrack(a.id, input());
  await processTrack(job(track.id), downloader);
  const stats = await audioLoudness(track.id);
  expect(Number(stats.input_i)).toBeGreaterThan(-25.5);
  expect(Number(stats.input_i)).toBeLessThan(-22.5);
});
it("rolls back frozen audio references together with a failed clip transaction", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  await processTrack(job(track.id), downloader);
  faults.rollbackClip = true;
  await expect(
    own.assets.create({
      inputs: [{ url: `mux://assets/${a.id}`, start_time: 0, end_time: 1 }],
    }),
  ).rejects.toMatchObject({ status: 500 });
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM text_tracks WHERE source_track_id=$1",
        [track.id],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM assets WHERE source_asset_id=$1",
        [a.id],
      )
    ).rows[0].n,
  ).toBe(0);
});
it("removes the retained original from a cancelled audio attempt after its late upload finishes", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  let entered!: () => void,
    release!: () => void,
    key = "";
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    }),
    original = s3.send.bind(s3);
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const c = command as {
      constructor: { name: string };
      input: { Key?: string };
    };
    if (
      c.constructor.name === "PutObjectCommand" &&
      c.input.Key?.endsWith("/original")
    ) {
      key = c.input.Key;
      entered();
      await gate;
      return (original as (...args: unknown[]) => Promise<unknown>)(command);
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
  }) as typeof s3.send);
  const pending = processTrack(job(track.id), downloader);
  try {
    await Promise.race([
      started,
      pending.then(() => {
        throw Error("Original upload gate not reached");
      }),
    ]);
    await own.assets.deleteTrack(a.id, track.id);
    release();
    await pending;
  } finally {
    release();
    await pending;
    spy.mockRestore();
  }
  const { HeadObjectCommand } = await import("@aws-sdk/client-s3");
  await expect(
    s3.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key })),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
});
it("track cleanup waits for dependent clip materialization without blocking unrelated tracks", async () => {
  const parent = await asset(),
    track = await own.assets.createTrack(parent.id, input());
  await processTrack(job(track.id), downloader);
  const child = await own.assets.create({
    inputs: [{ url: `mux://assets/${parent.id}`, start_time: 0, end_time: 1 }],
    playback_policies: ["public"],
  });
  assets.push(child.id);
  const childTrack = child.tracks!.find(
    (t) => t.type === "audio" && !t.primary,
  )!;
  await own.assets.deleteTrack(parent.id, track.id);
  const generation = (
    await pool.query("SELECT generation FROM text_tracks WHERE id=$1", [
      track.id,
    ])
  ).rows[0].generation;
  await expect(processTrackCleanup(job(track.id, generation))).rejects.toThrow(
    /materializ/i,
  );
  const { reconcileTracks } = await import(
    "../apps/api/src/modules/tracks/track-outbox.js"
  );
  await pool.query(
    "UPDATE track_attempts SET next_cleanup_at=now() WHERE track_id=$1",
    [track.id],
  );
  await reconcileTracks();
  const source = (
    await pool.query("SELECT source_key FROM text_tracks WHERE id=$1", [
      track.id,
    ])
  ).rows[0].source_key;
  const { HeadObjectCommand } = await import("@aws-sdk/client-s3");
  expect(
    (
      await s3.send(
        new HeadObjectCommand({ Bucket: config.bucket, Key: source }),
      )
    ).ContentLength,
  ).toBeGreaterThan(0);
  await processEncoding({
    data: { assetId: child.id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ assetId: string; generation: number }>);
  await processTrack(job(childTrack.id), downloader);
  await processTrackCleanup(job(track.id, generation));
  expect(
    (await own.assets.retrieve(child.id)).tracks!.find(
      (t) => t.id === childTrack.id,
    )?.status,
  ).toBe("ready");
});

it("serves an asset-owned elementary presentation that survives alternative deletion", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  await processTrack(job(track.id), downloader);
  const master = await app.inject(`/stream/${a.playback}.m3u8`);
  expect(master.statusCode).toBe(200);
  expect(master.body).toContain(`/presentation/v180/index.m3u8`);
  expect(master.body).toContain(`/presentation/audio/index.m3u8`);
  const video = await app.inject(
    `/stream/${a.playback}/presentation/v180/index.m3u8`,
  );
  expect(video.statusCode).toBe(200);
  const primaryAudio = await app.inject(
    `/stream/${a.playback}/presentation/audio/index.m3u8`,
  );
  expect(primaryAudio.statusCode).toBe(200);
  await own.assets.deleteTrack(a.id, track.id);
  const generation = (
    await pool.query("SELECT generation FROM text_tracks WHERE id=$1", [
      track.id,
    ])
  ).rows[0].generation;
  await processTrackCleanup(job(track.id, generation));
  expect(
    (await app.inject(`/stream/${a.playback}/presentation/audio/init.mp4`))
      .statusCode,
  ).toBe(200);
  expect((await app.inject(`/stream/${a.playback}.m3u8`)).statusCode).toBe(200);
});
it("recovers exhausted track cleanup and repeatedly removes remotely late writes", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  await processTrack(job(track.id), downloader);
  const row = (
    await pool.query(
      "SELECT output_prefix,source_key FROM text_tracks WHERE id=$1",
      [track.id],
    )
  ).rows[0];
  await own.assets.deleteTrack(a.id, track.id);
  // Model a lost writer acknowledgement and an exhausted cleanup job.
  // A fully acknowledged writer cannot produce a late PUT.
  const unconfirmed = await pool.query(
    `UPDATE track_attempts SET writer_finished_at=NULL,next_cleanup_at=now()
      WHERE track_id=$1 AND output_prefix=$2 AND writer_finished_at IS NOT NULL AND cleaned_at IS NULL`,
    [track.id, row.output_prefix],
  );
  expect(unconfirmed.rowCount).toBe(1);
  const { reconcileTracks } = await import(
    "../apps/api/src/modules/tracks/track-outbox.js"
  );
  await reconcileTracks();
  expect(
    (await pool.query("SELECT status FROM text_tracks WHERE id=$1", [track.id]))
      .rows[0].status,
  ).toBe("deleted");
  const { HeadObjectCommand } = await import("@aws-sdk/client-s3");
  await expect(
    s3.send(
      new HeadObjectCommand({ Bucket: config.bucket, Key: row.source_key }),
    ),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  // A remote object write can complete after cancellation and after the first sweep.
  await uploadFile(row.source_key, join(dir, "voice.wav"));
  const late = await s3.send(
    new HeadObjectCommand({ Bucket: config.bucket, Key: row.source_key }),
  );
  expect(late.ContentLength).toBe(audio.length);
  const due = await pool.query(
    `UPDATE track_attempts SET next_cleanup_at=now()
      WHERE track_id=$1 AND output_prefix=$2 AND writer_finished_at IS NULL AND cleaned_at IS NULL`,
    [track.id, row.output_prefix],
  );
  expect(due.rowCount).toBe(1);
  await reconcileTracks();
  await expect(
    s3.send(
      new HeadObjectCommand({ Bucket: config.bucket, Key: row.source_key }),
    ),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
});

it("reconciles retired presentation attempts while protecting the published presentation", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  await processTrack(job(track.id), downloader);
  const { reconcileAudioPresentations } = await import(
    "../apps/api/src/modules/assets/audio-presentation-cleanup.js"
  );
  const current = (
    await pool.query(
      "SELECT output_prefix FROM audio_presentations WHERE asset_id=$1",
      [a.id],
    )
  ).rows[0];
  const lost = randomUUID(),
    prefix = `assets/${a.id}/audio-presentations/1/${lost}`;
  await pool.query(
    "INSERT INTO audio_presentation_attempts(token,asset_id,output_prefix) VALUES($1,$2,$3)",
    [lost, a.id, prefix],
  );
  await uploadFile(prefix + "/late.mp4", join(dir, "video.mp4"));
  await pool.query(
    "UPDATE audio_presentation_attempts SET next_cleanup_at=now() WHERE asset_id=$1",
    [a.id],
  );
  await reconcileAudioPresentations();
  const { HeadObjectCommand } = await import("@aws-sdk/client-s3");
  await expect(
    s3.send(
      new HeadObjectCommand({
        Bucket: config.bucket,
        Key: prefix + "/late.mp4",
      }),
    ),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  expect(
    (
      await s3.send(
        new HeadObjectCommand({
          Bucket: config.bucket,
          Key: current.output_prefix + "/audio/init.mp4",
        }),
      )
    ).ContentLength,
  ).toBeGreaterThan(0);
  await uploadFile(prefix + "/late.mp4", join(dir, "video.mp4"));
  await pool.query(
    "UPDATE audio_presentation_attempts SET next_cleanup_at=now() WHERE token=$1",
    [lost],
  );
  await reconcileAudioPresentations();
  await expect(
    s3.send(
      new HeadObjectCommand({
        Bucket: config.bucket,
        Key: prefix + "/late.mp4",
      }),
    ),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
});
it("reauthorizes the elementary presentation after storage when the parent is deleted", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  await processTrack(job(track.id), downloader);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    }),
    original = s3.send.bind(s3);
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const c = command as {
      constructor: { name: string };
      input: { Key?: string };
    };
    if (
      c.constructor.name === "GetObjectCommand" &&
      c.input.Key?.includes("/audio-presentations/") &&
      c.input.Key.endsWith("/audio/init.mp4")
    ) {
      entered();
      await gate;
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
  }) as typeof s3.send);
  const pending = app
    .inject(`/stream/${a.playback}/presentation/audio/init.mp4`)
    .then((r) => r);
  try {
    await Promise.race([
      started,
      pending.then((r) => {
        throw Error("Storage not reached: " + r.statusCode);
      }),
    ]);
    await own.assets.delete(a.id);
    release();
    expect((await pending).statusCode).toBe(404);
  } finally {
    release();
    await pending;
    spy.mockRestore();
  }
});
it("shares an in-progress asset presentation without failing concurrent language jobs", async () => {
  const a = await asset(),
    row = (await pool.query("SELECT * FROM assets WHERE id=$1", [a.id]))
      .rows[0];
  const { ensureAudioPresentation } = await import(
    "../apps/worker/src/jobs/audio-presentation.js"
  );
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    }),
    original = s3.send.bind(s3);
  let held = false;
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const c = command as {
      constructor: { name: string };
      input: { Key?: string };
    };
    if (
      !held &&
      c.constructor.name === "PutObjectCommand" &&
      c.input.Key?.includes("/audio-presentations/")
    ) {
      held = true;
      entered();
      await gate;
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
  }) as typeof s3.send);
  const first = ensureAudioPresentation(row, new AbortController().signal);
  let follower: Promise<void> | undefined;
  try {
    await Promise.race([
      started,
      first.then(() => {
        throw Error("Presentation gate not reached");
      }),
    ]);
    follower = ensureAudioPresentation(row, new AbortController().signal);
    const outcome = await Promise.race([
      follower.then(
        () => "finished",
        (error) => error,
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("waiting"), 250),
      ),
    ]);
    expect(outcome).toBe("waiting");
    release();
    await Promise.all([first, follower]);
    expect(
      (
        await pool.query(
          "SELECT status FROM audio_presentations WHERE asset_id=$1",
          [a.id],
        )
      ).rows[0].status,
    ).toBe("ready");
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM audio_presentation_attempts WHERE asset_id=$1",
          [a.id],
        )
      ).rows[0].n,
    ).toBe(1);
  } finally {
    release();
    await Promise.allSettled([first, ...(follower ? [follower] : [])]);
    spy.mockRestore();
  }
});
it("fences presentation publication when parent deletion races a completed remote upload", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  let entered!: () => void,
    release!: () => void,
    key = "";
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    }),
    original = s3.send.bind(s3);
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const c = command as {
      constructor: { name: string };
      input: { Key?: string };
    };
    if (
      !key &&
      c.constructor.name === "PutObjectCommand" &&
      c.input.Key?.includes("/audio-presentations/")
    ) {
      key = c.input.Key;
      entered();
      await gate;
      return (original as (...args: unknown[]) => Promise<unknown>)(command);
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
  }) as typeof s3.send);
  const pending = processTrack(job(track.id), downloader);
  try {
    await Promise.race([
      started,
      pending.then(() => {
        throw Error("Presentation upload gate not reached");
      }),
    ]);
    await own.assets.delete(a.id);
    release();
    await pending;
  } finally {
    release();
    await pending;
    spy.mockRestore();
  }
  expect(
    (
      await pool.query(
        "SELECT status,output_prefix FROM audio_presentations WHERE asset_id=$1",
        [a.id],
      )
    ).rows[0],
  ).toMatchObject({ status: "preparing", output_prefix: null });
  const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
  expect(
    (
      await s3.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: `assets/${a.id}/audio-presentations/`,
        }),
      )
    ).Contents ?? [],
  ).toHaveLength(0);
  expect(
    await own.assets.retrieve(a.id).catch(() => undefined),
  ).toBeUndefined();
});
it.each(["delete", "expire"])(
  "rechecks native audio authorization after storage: %s",
  async (mode) => {
    const a = await asset(),
      track = await own.assets.createTrack(a.id, input());
    await processTrack(job(track.id), downloader);
    const native = (
      await pool.query(
        "SELECT playback_id,generation FROM assets WHERE id=$1",
        [a.id],
      )
    ).rows[0];
    const { createPlaybackSigner } = await import(
      "../packages/core/assets/playback.js"
    );
    const token = await createPlaybackSigner(config.signingSecret).sign(
      {
        assetId: a.id,
        tenantId: tenant,
        playbackId: native.playback_id,
        generation: native.generation,
      },
      mode === "expire" ? 2 : 60,
    );
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((r) => {
        entered = r;
      }),
      gate = new Promise<void>((r) => {
        release = r;
      }),
      original = s3.send.bind(s3);
    const spy = vi.spyOn(s3, "send").mockImplementation((async (
      command: unknown,
      ...args: unknown[]
    ) => {
      const c = command as {
        constructor: { name: string };
        input: { Key?: string };
      };
      if (
        c.constructor.name === "GetObjectCommand" &&
        c.input.Key?.endsWith("/audio/init.mp4")
      ) {
        entered();
        await gate;
      }
      return (original as (...args: unknown[]) => Promise<unknown>)(
        command,
        ...args,
      );
    }) as typeof s3.send);
    const pending = app
      .inject(
        `/media/${native.playback_id}/${native.generation}/audio/${track.id}/init.mp4?token=${encodeURIComponent(token)}`,
      )
      .then((r) => r);
    try {
      await Promise.race([
        started,
        pending.then((r) => {
          throw Error("Storage not reached: " + r.statusCode);
        }),
      ]);
      if (mode === "delete") await own.assets.delete(a.id);
      else await new Promise((resolve) => setTimeout(resolve, 2200));
      release();
      expect((await pending).statusCode).toBe(mode === "delete" ? 404 : 401);
    } finally {
      release();
      await pending;
      spy.mockRestore();
    }
  },
);
it.each(["explicit", "generated"])(
  "rejects clip primary metadata that duplicates an inherited audio name: %s",
  async (mode) => {
    const a = await asset(),
      track = await own.assets.createTrack(
        a.id,
        input(mode === "generated" ? "Spanish" : "Español"),
      );
    await processTrack(job(track.id), downloader);
    const response = await app.inject({
      method: "POST",
      url: "/video/v1/assets",
      headers: {
        authorization:
          "Basic " + Buffer.from(access + ":" + secret).toString("base64"),
      },
      payload: {
        inputs: [
          {
            url: `mux://assets/${a.id}`,
            start_time: 0,
            end_time: 1,
            language_code: "es",
            ...(mode === "explicit" ? { name: "Español" } : {}),
          },
        ],
      },
    });
    if (response.statusCode === 201) assets.push(response.json().data.id);
    expect(response.statusCode).toBe(400);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM assets WHERE source_asset_id=$1",
          [a.id],
        )
      ).rows[0].n,
    ).toBe(0);
  },
);
it("fences stale presentation ownership after its only language track is removed", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input()),
    token = randomUUID(),
    prefix = `assets/${a.id}/audio-presentations/1/${token}`;
  await pool.query(
    "INSERT INTO audio_presentations(asset_id,asset_generation,processing_token,processing_started_at) VALUES($1,1,$2,now()-interval '10 minutes')",
    [a.id, token],
  );
  await pool.query(
    "INSERT INTO audio_presentation_attempts(token,asset_id,output_prefix) VALUES($1,$2,$3)",
    [token, a.id, prefix],
  );
  await uploadFile(prefix + "/late.mp4", join(dir, "video.mp4"));
  await own.assets.deleteTrack(a.id, track.id);
  const generation = (
    await pool.query("SELECT generation FROM text_tracks WHERE id=$1", [
      track.id,
    ])
  ).rows[0].generation;
  await processTrackCleanup(job(track.id, generation));
  const { reconcileAudioPresentations } = await import(
    "../apps/api/src/modules/assets/audio-presentation-cleanup.js"
  );
  await reconcileAudioPresentations();
  expect(
    (
      await pool.query(
        "SELECT processing_token FROM audio_presentations WHERE asset_id=$1",
        [a.id],
      )
    ).rows[0].processing_token,
  ).toBeNull();
  const { HeadObjectCommand } = await import("@aws-sdk/client-s3");
  await expect(
    s3.send(
      new HeadObjectCommand({
        Bucket: config.bucket,
        Key: prefix + "/late.mp4",
      }),
    ),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  await uploadFile(prefix + "/late.mp4", join(dir, "video.mp4"));
  await pool.query(
    "UPDATE audio_presentation_attempts SET next_cleanup_at=now() WHERE token=$1",
    [token],
  );
  await reconcileAudioPresentations();
  await expect(
    s3.send(
      new HeadObjectCommand({
        Bucket: config.bucket,
        Key: prefix + "/late.mp4",
      }),
    ),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
});

it.each(["native", "public", "native-embed"])(
  "describes audio identities separately from text for %s playback",
  async (mode) => {
    const a = await asset(),
      track = await own.assets.createTrack(a.id, input());
    await processTrack(job(track.id), downloader);
    const native = (
      await pool.query(
        "SELECT playback_id,generation FROM assets WHERE id=$1",
        [a.id],
      )
    ).rows[0];
    const { createPlaybackSigner } = await import(
      "../packages/core/assets/playback.js"
    );
    const token = await createPlaybackSigner(config.signingSecret).sign(
      {
        assetId: a.id,
        tenantId: tenant,
        playbackId: native.playback_id,
        generation: native.generation,
      },
      60,
    );
    const response = await app.inject(
      mode === "native"
        ? {
            method: "POST",
            url: `/v1/assets/${a.id}/playback`,
            headers: { authorization: "Bearer " + secret },
          }
        : mode === "public"
          ? `/playback/${a.playback}`
          : `/playback/${native.playback_id}?native-token=${encodeURIComponent(token)}`,
    );
    expect(response.statusCode).toBe(200);
    expect(response.json().textTracks).toEqual([]);
    expect(response.json().audioTracks).toEqual(
      expect.arrayContaining([
        { id: primary, name: "English", language_code: "en", primary: true },
        { id: track.id, name: "Español", language_code: "es", primary: false },
      ]),
    );
    expect(JSON.stringify(response.json().audioTracks)).not.toContain(
      "source_key",
    );
  },
);
it("rejects alternate audio IDs on text media routes", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  await processTrack(job(track.id), downloader);
  for (const extension of ["vtt", "m3u8"])
    expect(
      (await app.inject(`/stream/${a.playback}/text/${track.id}.${extension}`))
        .statusCode,
    ).toBe(404);
});
it("reads coherent primary and alternative names after waiting for master storage", async () => {
  const a = await asset(),
    track = await own.assets.createTrack(a.id, input());
  await processTrack(job(track.id), downloader);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    }),
    original = s3.send.bind(s3);
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const c = command as {
      constructor: { name: string };
      input: { Key?: string };
    };
    if (
      c.constructor.name === "GetObjectCommand" &&
      c.input.Key?.endsWith("/master.m3u8")
    ) {
      entered();
      await gate;
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
  }) as typeof s3.send);
  const pending = app.inject(`/stream/${a.playback}.m3u8`).then((r) => r);
  try {
    await Promise.race([
      started,
      pending.then((r) => {
        throw Error("Storage not reached: " + r.statusCode);
      }),
    ]);
    await own.assets.updateTrack(a.id, primary, {
      language_code: "fr",
      name: "French",
    });
    await own.assets.updateTrack(a.id, track.id, { name: "English" });
    release();
    const master = await pending;
    expect(master.statusCode).toBe(200);
    expect(master.body).toContain('NAME="French"');
    expect(master.body.match(/NAME="English"/g)).toHaveLength(1);
  } finally {
    release();
    await pending;
    spy.mockRestore();
  }
});
