import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SignJWT, importPKCS8 } from "jose";
import type { JobWithMetadata } from "pg-boss";
import Mux from "@mux/ts";
import type { StaticRequest } from "../packages/contracts/mux.js";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { reconcileRenditions } from "../apps/api/src/modules/uploads/outbox.js";
import { processEncoding, processCleanup } from "../apps/worker/src/index.js";
import {
  processRendition,
  processRenditionCleanup,
  type RenditionJob,
} from "../apps/worker/src/jobs/renditions.js";
import { pool } from "../packages/core/infrastructure/db.js";
import {
  deletePrefix,
  uploadFile,
  s3,
} from "../packages/core/infrastructure/storage.js";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { config } from "../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
import { encodeStatic } from "../packages/media/processing/static.js";

const faults = vi.hoisted(() => ({ terminalEvent: false, cleanupPrefix: "" }));
vi.mock("../packages/core/assets/renditions.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../packages/core/assets/renditions.js")
    >();
  return {
    ...actual,
    renditionEvent: (...args: Parameters<typeof actual.renditionEvent>) => {
      if (
        faults.terminalEvent &&
        args[2] === "video.asset.static_rendition.errored"
      )
        throw new Error("Terminal transaction fault");
      return actual.renditionEvent(...args);
    },
  };
});
vi.mock(
  "../packages/core/infrastructure/storage.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../packages/core/infrastructure/storage.js")
      >();
    return {
      ...actual,
      deletePrefix: (prefix: string) => {
        if (faults.cleanupPrefix === prefix)
          throw new Error("Temporary storage cleanup fault");
        return actual.deletePrefix(prefix);
      },
    };
  },
);

const tenant = randomUUID(),
  other = randomUUID(),
  token = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  ids: string[] = [];
const app = await buildApp();
let sdk: Mux, dir: string, audio: Buffer, silent: Buffer;
const job = (id: string, generation = 1, retryCount = 0) =>
  ({
    data: { renditionId: id, generation },
    retryCount,
    retryLimit: 2,
  }) as JobWithMetadata<RenditionJob>;
const assetJob = (assetId: string, generation = 1) =>
  ({
    data: { assetId, generation },
    retryCount: 0,
    retryLimit: 2,
  }) as JobWithMetadata<{ assetId: string; generation: number }>;
beforeAll(async () => {
  for (const id of [tenant, other])
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Static rendition test",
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
  dir = await mkdtemp(join(tmpdir(), "static-tests-"));
  for (const withAudio of [true, false]) {
    const path = join(dir, withAudio ? "audio.mp4" : "silent.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30",
      ...(withAudio
        ? ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"]
        : []),
      "-t",
      "0.6",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      ...(withAudio ? ["-c:a", "aac"] : ["-an"]),
      path,
    ]);
    if (withAudio) audio = await readFile(path);
    else silent = await readFile(path);
  }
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
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
async function create(
  requests: StaticRequest[] = [],
  withAudio = true,
  policy: "public" | "signed" = "public",
) {
  const upload = await sdk.video.uploads.create({
    cors_origin: "*",
    new_asset_settings: {
      playback_policies: [policy],
      static_renditions: requests,
    },
  });
  const url = new URL(upload.url!);
  const response = await app.inject({
    method: "PUT",
    url: url.pathname + url.search,
    headers: { "content-type": "application/octet-stream" },
    payload: withAudio ? audio : silent,
  });
  expect(response.statusCode).toBe(200);
  const readyUpload = await sdk.video.uploads.retrieve(upload.id!);
  ids.push(readyUpload.asset_id!);
  return sdk.video.assets.retrieve(readyUpload.asset_id!);
}
it("creates requested files through the real SDK/upload flow; HLS becomes ready before static files, which decode and support range/download", async () => {
  const asset = await create([
    { resolution: "highest", passthrough: "export-1" },
    { resolution: "audio-only" },
  ]);
  expect(asset.static_renditions?.files?.map((f) => f.status)).toEqual([
    "preparing",
    "preparing",
  ]);
  expect(asset.static_renditions).not.toHaveProperty("status");
  const playback = asset.playback_ids![0].id;
  await processEncoding(assetJob(asset.id));
  expect((await app.inject(`/stream/${playback}.m3u8`)).statusCode).toBe(200);
  expect((await app.inject(`/stream/${playback}/highest.mp4`)).statusCode).toBe(
    404,
  );
  for (const file of asset.static_renditions!.files!)
    await processRendition(job(file.id!));
  const result = await sdk.video.assets.retrieve(asset.id);
  for (const file of result.static_renditions!.files!) {
    expect(file.status).toBe("ready");
    expect(typeof file.filesize).toBe("string");
    expect(Number(file.filesize)).toBeGreaterThan(0);
    const url = `/stream/${playback}/${file.name}`;
    const response = await app.inject(url);
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain(
      file.ext === "m4a" ? "audio/mp4" : "video/mp4",
    );
    const bytes = response.rawPayload;
    expect(bytes.indexOf(Buffer.from("moov"))).toBeLessThan(
      bytes.indexOf(Buffer.from("mdat")),
    );
    const path = join(dir, file.name!);
    await writeFile(path, bytes);
    const probe = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        path,
      ]),
    );
    expect(
      probe.streams.some((s: { codec_name: string }) => s.codec_name === "aac"),
    ).toBe(true);
    if (file.ext === "mp4")
      expect(probe.streams[0]).toMatchObject({
        codec_name: "h264",
        width: 640,
        height: 360,
      });
    else expect(probe.streams).toHaveLength(1);
    const range = await app.inject({ url, headers: { range: "bytes=0-31" } });
    expect(range.statusCode).toBe(206);
    expect(range.rawPayload).toEqual(bytes.subarray(0, 32));
    const head = await app.inject({ method: "HEAD", url });
    expect(head.body).toBe("");
    expect(Number(head.headers["content-length"])).toBe(bytes.length);
    const download = await app.inject(url + "?download=cats");
    expect(download.headers["content-disposition"]).toBe(
      `attachment; filename="cats.${file.ext}"`,
    );
    await processRendition(job(file.id!));
    const events = await pool.query(
      "SELECT payload FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.static_rendition.ready' AND payload->'data'->>'id'=$2",
      [tenant, file.id],
    );
    expect(events.rowCount).toBe(1);
    expect(events.rows[0].payload.data).toMatchObject({
      id: file.id,
      asset_id: asset.id,
      status: "ready",
    });
  }
});
it("rejects duplicate/mixed requests atomically, scopes resources to tenants, and rejects unsupported settings", async () => {
  for (const requests of [
    [{ resolution: "highest" }, { resolution: "360p" }],
    [
      { resolution: "highest" },
      { resolution: "highest", passthrough: "other" },
    ],
  ] as StaticRequest[][])
    await expect(
      sdk.video.uploads.create({
        cors_origin: "*",
        new_asset_settings: { static_renditions: requests },
      }),
    ).rejects.toMatchObject({ status: 400 });
  const asset = await create([{ resolution: "highest" }]);
  await expect(
    sdk.video.assets.createStaticRendition(asset.id, { resolution: "highest" }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    sdk.video.assets.createStaticRendition(asset.id, { resolution: "360p" }),
  ).rejects.toMatchObject({ status: 400 });
  await pool.query("UPDATE access_tokens SET tenant_id=$2 WHERE id=$1", [
    token,
    other,
  ]);
  try {
    await expect(
      sdk.video.assets.createStaticRendition(asset.id, {
        resolution: "audio-only",
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      sdk.video.assets.deleteStaticRendition(
        asset.id,
        asset.static_renditions!.files![0].id!,
      ),
    ).rejects.toMatchObject({ status: 404 });
  } finally {
    await pool.query("UPDATE access_tokens SET tenant_id=$2 WHERE id=$1", [
      token,
      tenant,
    ]);
  }
  const imported = await sdk.video.assets.create({
    inputs: [{ url: "https://example.com/source.mp4" }],
    static_renditions: [{ resolution: "audio-only" }],
  });
  ids.push(imported.id);
  expect(imported.static_renditions!.files![0]).toMatchObject({
    name: "audio.m4a",
    status: "preparing",
  });
});
it("adds explicit resolutions after readiness and skips upscaling or missing audio without failing the asset", async () => {
  const asset = await create([], false);
  expect(asset.static_renditions).toBeUndefined();
  await processEncoding(assetJob(asset.id));
  for (const resolution of ["360p", "720p", "audio-only"] as const) {
    const file = await sdk.video.assets.createStaticRendition(asset.id, {
      resolution,
    });
    await processRendition(job(file.id!));
  }
  const ready = await sdk.video.assets.retrieve(asset.id);
  expect(ready.status).toBe("ready");
  expect(
    Object.fromEntries(
      ready.static_renditions!.files!.map((f) => [f.resolution, f.status]),
    ),
  ).toEqual({ "360p": "ready", "720p": "skipped", "audio-only": "skipped" });
  expect(
    (await app.inject(`/stream/${asset.playback_ids![0].id}/audio.m4a`))
      .statusCode,
  ).toBe(404);
});
it("protects static files with signed playback, expiry, audience, and playback ID revocation", async () => {
  const asset = await create([{ resolution: "highest" }], true, "signed");
  await processEncoding(assetJob(asset.id));
  await processRendition(job(asset.static_renditions!.files![0].id!));
  const key = await sdk.system.signingKeys.create(),
    id = asset.playback_ids![0].id,
    url = `/stream/${id}/highest.mp4`;
  const privateKey = await importPKCS8(
    Buffer.from(key.private_key!, "base64").toString(),
    "RS256",
  );
  const sign = (aud: string, expiry: number) =>
    new SignJWT({ kid: key.id })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject(id)
      .setAudience(aud)
      .setExpirationTime(expiry)
      .sign(privateKey);
  expect((await app.inject(url)).statusCode).toBe(401);
  expect(
    (
      await app.inject(
        url + "?token=" + (await sign("t", Math.floor(Date.now() / 1000) + 60)),
      )
    ).statusCode,
  ).toBe(401);
  expect(
    (await app.inject(url + "?token=" + (await sign("v", 1)))).statusCode,
  ).toBe(401);
  const token = await sign("v", Math.floor(Date.now() / 1000) + 60);
  expect(
    (await app.inject(url + "?token=" + token + "&download=export")).statusCode,
  ).toBe(200);
  await sdk.video.assets.deletePlaybackId(asset.id, id);
  expect((await app.inject(url + "?token=" + token)).statusCode).toBe(404);
});
it("revokes a deleted file immediately, isolates its replacement, and parent deletion emits no child deleted events", async () => {
  const asset = await create([{ resolution: "highest" }]);
  await processEncoding(assetJob(asset.id));
  const old = asset.static_renditions!.files![0].id!,
    url = `/stream/${asset.playback_ids![0].id}/highest.mp4`;
  await processRendition(job(old));
  await sdk.video.assets.deleteStaticRendition(asset.id, old);
  expect((await app.inject(url)).statusCode).toBe(404);
  const replacement = await sdk.video.assets.createStaticRendition(asset.id, {
    resolution: "highest",
  });
  await processRendition(job(replacement.id!));
  await processRenditionCleanup(job(old, 2));
  expect((await app.inject(url)).statusCode).toBe(200);
  await sdk.video.assets.delete(asset.id);
  await processCleanup(assetJob(asset.id, 2));
  expect((await app.inject(url)).statusCode).toBe(404);
  const events = await pool.query(
    "SELECT payload FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.static_rendition.deleted' AND payload->'data'->>'asset_id'=$2",
    [tenant, asset.id],
  );
  expect(events.rowCount).toBe(1);
  expect(events.rows[0].payload.data.id).toBe(old);
});
it("cancels active work during parent deletion and prevents publication by an obsolete worker", async () => {
  const asset = await create([{ resolution: "highest" }]);
  await processEncoding(assetJob(asset.id));
  const file = asset.static_renditions!.files![0];
  let started!: () => void;
  const beginning = new Promise<void>((resolve) => {
    started = resolve;
  });
  const running = processRendition(
    job(file.id!),
    async (_input, _output, _resolution, _variants, signal) => {
      started();
      return new Promise((_resolve, reject) =>
        signal!.addEventListener(
          "abort",
          () => reject(new Error("cancelled")),
          { once: true },
        ),
      );
    },
  );
  await beginning;
  await sdk.video.assets.delete(asset.id);
  await expect(processCleanup(assetJob(asset.id, 2))).rejects.toThrow(
    "Static rendition cancellation",
  );
  await running;
  await processCleanup(assetJob(asset.id, 2));
  expect(
    (
      await pool.query(
        "SELECT status,processing_token FROM static_renditions WHERE id=$1",
        [file.id],
      )
    ).rows[0],
  ).toEqual({ status: "deleted", processing_token: null });
});
it("fences a replaced lease and cancels individual deletion without disturbing HLS", async () => {
  const asset = await create([{ resolution: "highest" }]);
  await processEncoding(assetJob(asset.id));
  const id = asset.static_renditions!.files![0].id!;
  let started!: () => void, release!: () => void;
  const beginning = new Promise<void>((resolve) => {
      started = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
  const old = processRendition(job(id), async (...args) => {
    const metadata = await encodeStatic(...args);
    started();
    await gate;
    return metadata;
  });
  await beginning;
  await pool.query(
    "UPDATE static_renditions SET processing_started_at=now()-interval '6 minutes' WHERE id=$1",
    [id],
  );
  await reconcileRenditions();
  await processRendition(job(id));
  release();
  await old;
  expect(
    (await app.inject(`/stream/${asset.playback_ids![0].id}/highest.mp4`))
      .statusCode,
  ).toBe(200);
  expect(
    (
      await pool.query(
        "SELECT id FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.static_rendition.ready' AND payload->'data'->>'id'=$2",
        [tenant, id],
      )
    ).rowCount,
  ).toBe(1);
  const audio = await sdk.video.assets.createStaticRendition(asset.id, {
    resolution: "audio-only",
  });
  const begin = new Promise<void>((resolve) => {
    started = resolve;
  });
  const running = processRendition(
    job(audio.id!),
    async (_a, _b, _c, _d, signal) => {
      started();
      return new Promise((_resolve, reject) =>
        signal!.addEventListener(
          "abort",
          () => reject(new Error("cancelled")),
          { once: true },
        ),
      );
    },
  );
  await begin;
  await sdk.video.assets.deleteStaticRendition(asset.id, audio.id!);
  await expect(processRenditionCleanup(job(audio.id!, 2))).rejects.toThrow(
    "cancellation",
  );
  await running;
  await processRenditionCleanup(job(audio.id!, 2));
  expect(
    (await app.inject(`/stream/${asset.playback_ids![0].id}.m3u8`)).statusCode,
  ).toBe(200);
});
it("recovers a stale lease, retries transient errors, and snapshots terminal asset-ingest and rendition errors", async () => {
  const asset = await create([{ resolution: "highest" }]);
  await processEncoding(assetJob(asset.id));
  const id = asset.static_renditions!.files![0].id!;
  await pool.query(
    "UPDATE static_renditions SET processing_token=$2,processing_started_at=now()-interval '6 minutes' WHERE id=$1",
    [id, randomUUID()],
  );
  await pool.query(
    "UPDATE rendition_outbox SET sent_at=now() WHERE rendition_id=$1",
    [id],
  );
  await reconcileRenditions();
  expect(
    (
      await pool.query(
        "SELECT sent_at FROM rendition_outbox WHERE rendition_id=$1",
        [id],
      )
    ).rows[0].sent_at,
  ).toBeNull();
  const failure = async () => {
    throw new Error("Temporary encoder failure");
  };
  await expect(processRendition(job(id), failure)).rejects.toThrow(
    "Temporary encoder",
  );
  await processRendition(job(id, 1, 2), failure);
  expect(
    (await sdk.video.assets.retrieve(asset.id)).static_renditions!.files![0]
      .status,
  ).toBe("errored");
  const failed = await create([{ resolution: "highest" }]);
  await pool.query("UPDATE assets SET status='errored' WHERE id=$1", [
    failed.id,
  ]);
  await reconcileRenditions();
  await reconcileRenditions();
  const events = await pool.query(
    "SELECT payload FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.static_rendition.errored' AND payload->'data'->>'asset_id'=$2",
    [tenant, failed.id],
  );
  expect(events.rowCount).toBe(1);
  expect(events.rows[0].payload.data.error.messages).toEqual([
    "ASSET_INGEST_ERROR",
  ]);
});
it("preserves portrait geometry and square pixels in a downloadable file", async () => {
  const input = join(dir, "portrait.mp4"),
    output = join(dir, "portrait-export.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=360x640:rate=30",
    "-t",
    "0.3",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    input,
  ]);
  const result = await encodeStatic(input, output, "270p", [
    { name: "v360", width: 360, height: 640, bandwidth: 800000 },
  ]);
  expect(result).toMatchObject({
    width: 270,
    height: 480,
    resolutionTier: "720p",
  });
  const probe = JSON.parse(
    await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-show_streams",
      "-of",
      "json",
      output,
    ]),
  );
  expect(probe.streams[0].sample_aspect_ratio).toBe("1:1");
});
it("recovers preparing without a lease when the final terminal transaction rolls back", async () => {
  const asset = await create([{ resolution: "highest" }]);
  await processEncoding(assetJob(asset.id));
  const id = asset.static_renditions!.files![0].id!;
  faults.terminalEvent = true;
  try {
    await expect(
      processRendition(job(id, 1, 2), async () => {
        throw new Error("Encoder failed");
      }),
    ).rejects.toThrow("Terminal transaction fault");
  } finally {
    faults.terminalEvent = false;
  }
  expect(
    (
      await pool.query(
        "SELECT status,processing_token FROM static_renditions WHERE id=$1",
        [id],
      )
    ).rows[0],
  ).toEqual({ status: "preparing", processing_token: null });
  await pool.query(
    "UPDATE rendition_outbox SET sent_at=now()-interval '6 minutes' WHERE rendition_id=$1",
    [id],
  );
  await reconcileRenditions();
  expect(
    (
      await pool.query(
        "SELECT sent_at FROM rendition_outbox WHERE rendition_id=$1",
        [id],
      )
    ).rows[0].sent_at,
  ).toBeNull();
  await processRendition(job(id));
  expect(
    (await sdk.video.assets.retrieve(asset.id)).static_renditions!.files![0]
      .status,
  ).toBe("ready");
});
it("retries durable orphan cleanup after storage failure, preserves the winning file, and sweeps late obsolete writes", async () => {
  const asset = await create([{ resolution: "highest" }]);
  await processEncoding(assetJob(asset.id));
  const id = asset.static_renditions!.files![0].id!;
  const oldToken = randomUUID(),
    prefix = `assets/${asset.id}/static/${id}/1/${oldToken}`,
    key = prefix + "/highest.mp4";
  await uploadFile(key, join(dir, "audio.mp4"));
  await pool.query(
    "INSERT INTO static_attempts(token,rendition_id,output_prefix) VALUES($1,$2,$3)",
    [oldToken, id, prefix],
  );
  await pool.query(
    "UPDATE static_renditions SET processing_token=$2,processing_started_at=now()-interval '6 minutes' WHERE id=$1",
    [id, oldToken],
  );
  faults.cleanupPrefix = prefix + "/";
  try {
    await reconcileRenditions();
  } finally {
    faults.cleanupPrefix = "";
  }
  const objects = async () =>
    (
      await s3.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: prefix + "/",
        }),
      )
    ).Contents ?? [];
  expect(await objects()).toHaveLength(1);
  await processRendition(job(id));
  const sweep = async () => {
    await pool.query(
      "UPDATE static_attempts SET next_cleanup_at=now() WHERE token=$1",
      [oldToken],
    );
    await reconcileRenditions();
  };
  await sweep();
  expect(await objects()).toHaveLength(0);
  // An old process might finish an already-started S3 write after its first sweep.
  await uploadFile(key, join(dir, "audio.mp4"));
  await sweep();
  expect(await objects()).toHaveLength(0);
  expect(
    (await app.inject(`/stream/${asset.playback_ids![0].id}/highest.mp4`))
      .statusCode,
  ).toBe(200);
});
