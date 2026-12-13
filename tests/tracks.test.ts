import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { JobWithMetadata } from "pg-boss";
import Mux from "@mux/ts";
import { SignJWT, importPKCS8 } from "jose";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { config } from "../packages/core/infrastructure/config.js";
import { deletePrefix } from "../packages/core/infrastructure/storage.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
import {
  createSourceDownloader,
  SourceError,
} from "../packages/media/processing/ingest.js";
import { processEncoding, processCleanup } from "../apps/worker/src/index.js";
import {
  processTrack,
  processTrackCleanup,
  type TrackJob,
} from "../apps/worker/src/jobs/tracks.js";
import { processRendition } from "../apps/worker/src/jobs/renditions.js";
import { reconcileTracks } from "../apps/api/src/modules/tracks/track-outbox.js";
import type { TextTrackRequest } from "../packages/contracts/mux.js";
const faults = vi.hoisted(() => ({
  terminal: false,
  commitAck: false,
  inFlightAck: false,
  commitFinished: false,
}));
vi.mock("../packages/core/infrastructure/db.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../packages/core/infrastructure/db.js")
    >();
  return {
    ...actual,
    transaction: async <T>(fn: Parameters<typeof actual.transaction<T>>[0]) => {
      let publishing = false;
      const execute: typeof fn = async (db) => {
        const original = db.query;
        db.query = function (this: typeof db, ...args: any[]) {
          const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
          if (
            typeof sql === "string" &&
            /UPDATE (?:assets|text_tracks|static_renditions) SET status='ready'/.test(
              sql,
            )
          )
            publishing = true;
          return (original as Function).apply(this, args);
        } as typeof db.query;
        try {
          return await fn(db);
        } finally {
          db.query = original;
        }
      };
      if (faults.inFlightAck) {
        const client = await actual.pool.connect();
        let deferred = false;
        try {
          await client.query("BEGIN");
          const result = await execute(client);
          if (result === true && publishing) {
            faults.inFlightAck = false;
            faults.commitFinished = false;
            deferred = true;
            setTimeout(() => {
              void client
                .query("COMMIT")
                .then(() => {
                  faults.commitFinished = true;
                })
                .finally(() => client.release());
            }, 250);
            throw new Error(
              "Publication acknowledgment lost while commit is pending",
            );
          }
          await client.query("COMMIT");
          return result;
        } catch (error) {
          if (!deferred) await client.query("ROLLBACK");
          throw error;
        } finally {
          if (!deferred) client.release();
        }
      }
      const result = await actual.transaction(execute);
      if (faults.commitAck && result === true && publishing) {
        faults.commitAck = false;
        throw new Error("Committed but acknowledgment lost");
      }
      return result;
    },
  };
});
vi.mock("../packages/core/assets/tracks.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../packages/core/assets/tracks.js")>();
  return {
    ...actual,
    trackEvent: (...args: Parameters<typeof actual.trackEvent>) => {
      if (faults.terminal && args[2].endsWith(".errored"))
        throw new Error("Terminal transaction failure");
      return actual.trackEvent(...args);
    },
  };
});
const tenant = randomUUID(),
  other = randomUUID(),
  token = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  ids: string[] = [];
const app = await buildApp();
let sdk: Mux, dir: string, video: Buffer, port: number;
const srt =
  "1\n00:00:00,000 --> 00:00:01,000\nHola mundo\n\n2\n00:00:01,000 --> 00:00:02,000\nAdiós\n";
const vtt = "WEBVTT\n\n00:00.000 --> 00:02.000 align:start\n<v Ana>Bonjour\n";
const server = createServer((req, res) => {
  res.writeHead(200);
  res.end(
    req.url?.startsWith("/video")
      ? video
      : req.url?.startsWith("/bad")
        ? "not captions"
        : req.url?.startsWith("/vtt")
          ? vtt
          : srt,
  );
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
const job = (id: string, generation = 1, retryCount = 0) =>
  ({
    data: { trackId: id, generation },
    retryCount,
    retryLimit: 2,
  }) as JobWithMetadata<TrackJob>;
const assetJob = (assetId: string, generation = 1) =>
  ({
    data: { assetId, generation },
    retryCount: 0,
    retryLimit: 2,
  }) as JobWithMetadata<{ assetId: string; generation: number }>;
const request = (name = "Español"): TextTrackRequest => ({
  url: "https://captions.example/srt?private-caption-secret",
  type: "text",
  text_type: "subtitles",
  language_code: "es",
  name,
  closed_captions: true,
});
beforeAll(async () => {
  for (const id of [tenant, other])
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Tracks test",
    ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      token,
      hashSecret(secret),
      tenant,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  sdk = new Mux({
    tokenId: token,
    tokenSecret: secret,
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    maxRetries: 0,
  });
  dir = await mkdtemp(join(tmpdir(), "track-tests-"));
  const path = join(dir, "video.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x120:rate=30",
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
    path,
  ]);
  video = await readFile(path);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await app.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
async function create(initial: TextTrackRequest[] = [], signed = false) {
  const upload = await sdk.video.uploads.create({
    cors_origin: "*",
    new_asset_settings: {
      playback_policies: [signed ? "signed" : "public"],
      inputs: [{}, ...initial],
    },
  });
  expect(JSON.stringify(upload)).not.toContain("private-caption-secret");
  const u = new URL(upload.url!);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: u.pathname + u.search,
        headers: { "content-type": "application/octet-stream" },
        payload: video,
      })
    ).statusCode,
  ).toBe(200);
  const id = (await sdk.video.uploads.retrieve(upload.id!)).asset_id!;
  ids.push(id);
  return sdk.video.assets.retrieve(id);
}
it("processes initial SRT independently, includes primary tracks, and serves HLS and sidecar metadata through the SDK", async () => {
  const asset = await create([request()]);
  const track = asset.tracks![0];
  expect(track.status).toBe("preparing");
  expect(track).not.toHaveProperty("duration");
  await processEncoding(assetJob(asset.id));
  let ready = await sdk.video.assets.retrieve(asset.id);
  expect(ready.tracks?.find((t) => t.type === "video")).toMatchObject({
    max_width: 160,
    max_height: 120,
    max_frame_rate: 30,
  });
  expect(ready.tracks?.find((t) => t.type === "audio")).toMatchObject({
    primary: true,
    max_channels: 1, // The source fixture is mono; encoding now preserves its layout.
  });
  const playback = ready.playback_ids![0].id;
  expect((await app.inject(`/stream/${playback}.m3u8`)).body).not.toContain(
    "TYPE=SUBTITLES",
  );
  await processTrack(job(track.id!), downloader);
  await processTrack(job(track.id!), downloader);
  ready = await sdk.video.assets.retrieve(asset.id);
  expect(ready.tracks?.find((t) => t.id === track.id)).toMatchObject({
    status: "ready",
    text_source: "uploaded",
    language_code: "es",
  });
  const master = await app.inject(
    `/stream/${playback}.m3u8?default_subtitles_lang=es-MX`,
  );
  expect(master.body).toContain("DEFAULT=YES");
  expect(master.body).toContain(
    "public.accessibility.transcribes-spoken-dialog",
  );
  const list = await app.inject(`/stream/${playback}/text/${track.id}.m3u8`);
  expect(list.body).toContain("#EXT-X-ENDLIST");
  expect(list.body).toContain(`/text/${track.id}.vtt`);
  const sidecar = await app.inject(`/stream/${playback}/text/${track.id}.vtt`);
  expect(sidecar.statusCode).toBe(200);
  expect(sidecar.headers["content-type"]).toContain("text/vtt");
  expect(sidecar.body).toContain("Hola mundo");
  const head = await app.inject({
    method: "HEAD",
    url: `/stream/${playback}/text/${track.id}.vtt`,
  });
  expect(head.body).toBe("");
  expect(Number(head.headers["content-length"])).toBe(
    sidecar.rawPayload.length,
  );
  const range = await app.inject({
    url: `/stream/${playback}/text/${track.id}.vtt`,
    headers: { range: "bytes=0-5" },
  });
  expect(range.statusCode).toBe(206);
  expect(range.body).toBe("WEBVTT");
  expect(
    (
      await pool.query("SELECT source_url FROM text_tracks WHERE id=$1", [
        track.id,
      ])
    ).rows[0].source_url,
  ).toBeNull();
  const events = await pool.query(
    "SELECT payload FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.track.ready' AND payload->'data'->>'id'=$2",
    [tenant, track.id],
  );
  expect(events.rowCount).toBe(1);
  expect(events.rows[0].payload.data.asset_id).toBe(asset.id);
  expect(
    JSON.stringify(
      (
        await pool.query(
          "SELECT payload FROM webhook_events WHERE tenant_id=$1",
          [tenant],
        )
      ).rows,
    ),
  ).not.toContain("private-caption-secret");
});
it("creates initial text inputs through URL ingest and supports adding/editing/deleting tracks after readiness", async () => {
  const asset = await sdk.video.assets.create({
    inputs: [{ url: "https://captions.example/video" }, request()],
    playback_policies: ["public"],
  });
  ids.push(asset.id);
  await expect(
    sdk.video.assets.createTrack(asset.id, request("Too early")),
  ).rejects.toMatchObject({ status: 400 });
  await processEncoding(assetJob(asset.id), downloader);
  const track = await sdk.video.assets.createTrack(asset.id, {
    ...request("French"),
    url: "https://captions.example/vtt",
    language_code: "fr",
    closed_captions: false,
  });
  await processTrack(job(track.id!), downloader);
  const changed = await sdk.video.assets.updateTrack(asset.id, track.id!, {
    name: "Français",
    passthrough: "edited",
    language_code: "fr-CA",
  });
  expect(changed).toMatchObject({
    name: "Français",
    passthrough: "edited",
    language_code: "fr-CA",
    status: "ready",
  });
  const url = `/stream/${asset.playback_ids![0].id}`;
  expect((await app.inject(url + ".m3u8")).body).toContain('NAME="Français"');
  await sdk.video.assets.deleteTrack(asset.id, track.id!);
  expect((await app.inject(`${url}/text/${track.id}.vtt`)).statusCode).toBe(
    404,
  );
  await processTrackCleanup(job(track.id!, 2));
  expect((await app.inject(url + ".m3u8")).body).not.toContain("Français");
});
it("enforces uniqueness, BCP47, text-only options, safe names, public source URLs and tenant boundaries", async () => {
  const a = await create();
  await processEncoding(assetJob(a.id));
  const track = await sdk.video.assets.createTrack(a.id, request());
  for (const body of [
    { ...request() },
    { ...request("Other"), language_code: "en_US" },
    { ...request("Other"), name: 'bad"\nURI="x' },
    { ...request("Other"), url: "http://127.0.0.1/private" },
    { ...request("Other"), type: "audio" },
    { ...request("Other"), text_type: "captions" },
  ])
    await expect(
      sdk.video.assets.createTrack(a.id, body as TextTrackRequest),
    ).rejects.toMatchObject({ status: 400 });
  const b = await create();
  await processEncoding(assetJob(b.id));
  await processTrack(job(track.id!), downloader);
  expect(
    (await app.inject(`/stream/${b.playback_ids![0].id}/text/${track.id}.vtt`))
      .statusCode,
  ).toBe(404);
  await pool.query("UPDATE access_tokens SET tenant_id=$2 WHERE id=$1", [
    token,
    other,
  ]);
  try {
    await expect(
      sdk.video.assets.updateTrack(a.id, track.id!, { name: "No" }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      sdk.video.assets.deleteTrack(a.id, track.id!),
    ).rejects.toMatchObject({ status: 404 });
  } finally {
    await pool.query("UPDATE access_tokens SET tenant_id=$2 WHERE id=$1", [
      token,
      tenant,
    ]);
  }
});
it("authenticates every signed subtitle request and signs default language selection", async () => {
  const a = await create([request()], true);
  await processEncoding(assetJob(a.id));
  const track = a.tracks![0];
  await processTrack(job(track.id!), downloader);
  const key = await sdk.system.signingKeys.create(),
    id = a.playback_ids![0].id,
    privateKey = await importPKCS8(
      Buffer.from(key.private_key!, "base64").toString(),
      "RS256",
    );
  const token = await new SignJWT({ kid: key.id, default_subtitles_lang: "es" })
    .setProtectedHeader({ alg: "RS256" })
    .setAudience("v")
    .setSubject(id)
    .setExpirationTime("5m")
    .sign(privateKey);
  const master = await app.inject(`/stream/${id}.m3u8?token=${token}`);
  expect(master.statusCode).toBe(200);
  expect(master.body).toContain("DEFAULT=YES");
  const mixed = await new SignJWT({
    kid: key.id,
    default_subtitles_lang: "es-mx",
  })
    .setProtectedHeader({ alg: "RS256" })
    .setAudience("v")
    .setSubject(id)
    .setExpirationTime("5m")
    .sign(privateKey);
  expect(
    (
      await app.inject(
        `/stream/${id}.m3u8?token=${mixed}&default_subtitles_lang=es-mx`,
      )
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject(
        `/stream/${id}.m3u8?token=${token}&default_subtitles_lang=fr`,
      )
    ).statusCode,
  ).toBe(400);
  for (const ext of ["m3u8", "vtt"]) {
    const url = `/stream/${id}/text/${track.id}.${ext}`;
    expect((await app.inject(url)).statusCode).toBe(401);
    expect((await app.inject(url + "?token=" + token)).statusCode).toBe(200);
  }
  await sdk.video.assets.deletePlaybackId(a.id, id);
  expect(
    (await app.inject(`/stream/${id}/text/${track.id}.vtt?token=${token}`))
      .statusCode,
  ).toBe(404);
});
it("serves chapters separately from subtitle selections and rejects closed-captions flags for chapters", async () => {
  const a = await create();
  await processEncoding(assetJob(a.id));
  await expect(
    sdk.video.assets.createTrack(a.id, { ...request(), text_type: "chapters" }),
  ).rejects.toMatchObject({ status: 400 });
  const chapter = await sdk.video.assets.createTrack(a.id, {
    url: "https://captions.example/vtt",
    type: "text",
    text_type: "chapters",
    language_code: "en",
    name: "Chapters",
  });
  await processTrack(job(chapter.id!), downloader);
  expect(
    (await app.inject(`/stream/${a.playback_ids![0].id}.m3u8`)).body,
  ).not.toContain("Chapters");
  expect(
    (
      await app.inject(
        `/stream/${a.playback_ids![0].id}/text/${chapter.id}.vtt`,
      )
    ).statusCode,
  ).toBe(200);
});
it("isolates malformed captions from video readiness and recovers a rolled-back terminal transaction", async () => {
  const a = await create();
  await processEncoding(assetJob(a.id));
  const t = await sdk.video.assets.createTrack(a.id, {
    ...request(),
    url: "https://captions.example/bad",
  });
  await processTrack(job(t.id!), downloader);
  expect((await sdk.video.assets.retrieve(a.id)).status).toBe("ready");
  expect(
    (await sdk.video.assets.retrieve(a.id)).tracks?.find((x) => x.id === t.id)
      ?.status,
  ).toBe("errored");
  const retry = await sdk.video.assets.createTrack(a.id, request("Retry"));
  faults.terminal = true;
  try {
    await expect(
      processTrack(job(retry.id!, 1, 2), async () => {
        throw new SourceError("SOURCE_DOWNLOAD_FAILED", false);
      }),
    ).rejects.toThrow("Terminal transaction failure");
  } finally {
    faults.terminal = false;
  }
  await pool.query(
    "UPDATE track_outbox SET sent_at=now()-interval '6 minutes' WHERE track_id=$1",
    [retry.id],
  );
  await reconcileTracks();
  expect(
    (
      await pool.query("SELECT sent_at FROM track_outbox WHERE track_id=$1", [
        retry.id,
      ])
    ).rows[0].sent_at,
  ).toBeNull();
  await processTrack(job(retry.id!), downloader);
  expect(
    (await sdk.video.assets.retrieve(a.id)).tracks?.find(
      (x) => x.id === retry.id,
    )?.status,
  ).toBe("ready");
});
it("cancels deletion during download, permits replacement names, and parent deletion revokes every text URL", async () => {
  const a = await create([request()]);
  await processEncoding(assetJob(a.id));
  const id = a.tracks![0].id!;
  let started!: () => void;
  const begin = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = processTrack(job(id), async (_url, _path, options) => {
    started();
    return new Promise((_resolve, reject) =>
      options?.signal?.addEventListener(
        "abort",
        () => reject(new Error("cancelled")),
        { once: true },
      ),
    );
  });
  await begin;
  await sdk.video.assets.deleteTrack(a.id, id);
  await expect(processTrackCleanup(job(id, 2))).rejects.toThrow("cancellation");
  await pending;
  await processTrackCleanup(job(id, 2));
  const replacement = await sdk.video.assets.createTrack(a.id, request());
  await processTrack(job(replacement.id!), downloader);
  await sdk.video.assets.delete(a.id);
  await processCleanup(assetJob(a.id, 2));
  expect(
    (
      await app.inject(
        `/stream/${a.playback_ids![0].id}/text/${replacement.id}.vtt`,
      )
    ).statusCode,
  ).toBe(404);
  const rows = await pool.query(
    "SELECT status,source_url FROM text_tracks WHERE asset_id=$1",
    [a.id],
  );
  expect(
    rows.rows.every((t) => t.status === "deleted" && t.source_url === null),
  ).toBe(true);
});
it("preserves committed HLS, MP4 and captions when the publication acknowledgment is lost", async () => {
  const a = await create([request()]);
  faults.commitAck = true;
  await processEncoding(assetJob(a.id));
  const base = `/stream/${a.playback_ids![0].id}`;
  expect((await app.inject(base + ".m3u8")).statusCode).toBe(200);
  faults.commitAck = true;
  await processTrack(job(a.tracks![0].id!), downloader);
  expect(
    (await app.inject(`${base}/text/${a.tracks![0].id}.vtt`)).statusCode,
  ).toBe(200);
  const rendition = await sdk.video.assets.createStaticRendition(a.id, {
    resolution: "highest",
  });
  faults.commitAck = true;
  await processRendition({
    data: { renditionId: rendition.id!, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as Parameters<typeof processRendition>[0]);
  expect((await app.inject(base + "/highest.mp4")).statusCode).toBe(200);
  expect(faults.commitAck).toBe(false);
});
it("supports private-use and grandfathered language tags for track metadata and public playback defaults", async () => {
  const a = await create();
  await processEncoding(assetJob(a.id));
  for (const language_code of ["x-private", "i-klingon"]) {
    const t = await sdk.video.assets.createTrack(a.id, {
      ...request(language_code),
      language_code,
    });
    await processTrack(job(t.id!), downloader);
    const manifest = await app.inject(
      `/stream/${a.playback_ids![0].id}.m3u8?default_subtitles_lang=${language_code}`,
    );
    expect(manifest.statusCode).toBe(200);
    expect(manifest.body).toContain("DEFAULT=YES");
  }
});
it("waits for an in-flight ambiguous publication before deciding whether any published file can be deleted", async () => {
  const a = await create([request()]),
    base = `/stream/${a.playback_ids![0].id}`;
  faults.inFlightAck = true;
  await expect(processEncoding(assetJob(a.id))).rejects.toThrow(
    "commit is pending",
  );
  await vi.waitFor(() => expect(faults.commitFinished).toBe(true));
  expect((await app.inject(base + ".m3u8")).statusCode).toBe(200);
  faults.inFlightAck = true;
  await expect(processTrack(job(a.tracks![0].id!), downloader)).rejects.toThrow(
    "commit is pending",
  );
  await vi.waitFor(() => expect(faults.commitFinished).toBe(true));
  expect(
    (await app.inject(`${base}/text/${a.tracks![0].id}.vtt`)).statusCode,
  ).toBe(200);
  const rendition = await sdk.video.assets.createStaticRendition(a.id, {
    resolution: "highest",
  });
  faults.inFlightAck = true;
  await expect(
    processRendition({
      data: { renditionId: rendition.id!, generation: 1 },
      retryCount: 0,
      retryLimit: 2,
    } as Parameters<typeof processRendition>[0]),
  ).rejects.toThrow("commit is pending");
  await vi.waitFor(() => expect(faults.commitFinished).toBe(true));
  expect((await app.inject(base + "/highest.mp4")).statusCode).toBe(200);
});
