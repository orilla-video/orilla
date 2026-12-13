import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import {
  readFile,
  writeFile,
  mkdtemp,
  rm,
  copyFile,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Mux from "@mux/ts";
import { Orilla } from "../packages/sdk/src/index.js";
const faults = vi.hoisted(() => ({ encode: false }));
vi.mock("../packages/media/processing/encode.js", async (original) => {
  const actual =
    await original<typeof import("../packages/media/processing/encode.js")>();
  return {
    ...actual,
    encodeVideo: (...args: Parameters<typeof actual.encodeVideo>) => {
      if (faults.encode) throw Error("Transient encoder fault");
      return actual.encodeVideo(...args);
    },
  };
});
const tenant = randomUUID(),
  foreign = randomUUID(),
  token = randomUUID(),
  secret = randomUUID(),
  owned: string[] = [],
  database = "overlays_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL;
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  sdk: Orilla,
  mux: Mux,
  dir: string,
  created = false;
const basic = {
    authorization:
      "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
  },
  native = { authorization: "Bearer " + secret };
const overlay = {
  url: "https://images.example.test/logo.png?private=source",
  overlay_settings: {
    width: "25%",
    horizontal_align: "right",
    vertical_align: "bottom",
    horizontal_margin: "2%",
    vertical_margin: "2%",
  },
};
const settings = { playback_policies: ["public"], inputs: [overlay] } as any;
const job = (assetId: string, retryCount = 0, generation = 1) =>
  ({ data: { assetId, generation }, retryCount, retryLimit: 2 }) as any;
const row = async (id: string) =>
  (await pool.query("SELECT * FROM assets WHERE id=$1", [id])).rows[0];
const create = async (extra: any = {}) => {
  const a = await sdk.assets.create({
    inputs: [{ url: "https://videos.example.test/source.mp4" }, overlay],
    playback_policies: ["public"],
    ...extra,
  });
  owned.push(a.id);
  return a;
};
const load = async (address: string, path: string) => {
  expect(address).toBe(overlay.url);
  await copyFile(join(dir, "logo.png"), path);
  return (await stat(path)).size;
};
async function processAsset(id: string, loader = load, retry = 0) {
  await (
    await import("../apps/worker/src/index.js")
  ).processEncoding(job(id, retry), loader);
}
beforeAll(async () => {
  const local = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  admin = new Pool({
    connectionString: previous ?? local.DATABASE_URL,
    max: 1,
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(previous ?? local.DATABASE_URL);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Overlay tests'),($2,'Foreign')",
    [tenant, foreign],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(secret).digest("hex"),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      token,
      createHash("sha256").update(secret).digest("hex"),
      tenant,
      ["video:read", "video:write"],
    ],
  );
  app = await (await import("../apps/api/src/app.js")).buildApp();
  const baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  sdk = new Orilla({ baseURL, tokenId: token, tokenSecret: secret });
  mux = new Mux({
    baseURL,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
  dir = await mkdtemp(join(tmpdir(), "watermarks-"));
  const { runMediaProcess } = await import(
      "../packages/media/processing/encode.js"
    ),
    { config } = await import("../packages/core/infrastructure/config.js");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=24",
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
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    join(dir, "source.mp4"),
  ]);
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=40x20",
    "-frames:v",
    "1",
    "-threads",
    "1",
    join(dir, "logo.png"),
  ]);
});
afterAll(async () => {
  try {
    await app?.close();
    if (pool) {
      const { s3 } = await import("../packages/core/infrastructure/storage.js"),
        { config } = await import("../packages/core/infrastructure/config.js"),
        { AbortMultipartUploadCommand } = await import("@aws-sdk/client-s3");
      for (const u of (await pool.query("SELECT object_key,s3_id FROM uploads"))
        .rows)
        if (u.s3_id)
          await s3
            .send(
              new AbortMultipartUploadCommand({
                Bucket: config.bucket,
                Key: u.object_key,
                UploadId: u.s3_id,
              }),
            )
            .catch(() => {});
      const { deletePrefix } = await import(
        "../packages/core/infrastructure/storage.js"
      );
      for (const id of owned) await deletePrefix(`assets/${id}/`);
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
// Rejecting the new input schema used to prevent all watermark creation.
it("accepts mixed image/text inputs through both SDKs and keeps URLs in private input history", async () => {
  const a = await create({
    inputs: [
      { url: "https://videos.example.test/source.mp4" },
      overlay,
      {
        type: "text",
        text_type: "subtitles",
        language_code: "es",
        url: "https://captions.example.test/es.vtt",
      },
    ],
  });
  expect((await row(a.id)).input_info.map((i: any) => i.settings.url)).toEqual([
    "https://videos.example.test/source.mp4",
    overlay.url,
    "https://captions.example.test/es.vtt",
  ]);
  expect(
    (
      await pool.query("SELECT track_type FROM text_tracks WHERE asset_id=$1", [
        a.id,
      ])
    ).rows,
  ).toEqual([{ track_type: "text" }]);
  expect(JSON.stringify(a)).not.toContain("private=source");
  const info = await sdk.assets.inputInfo(a.id);
  expect(info[1].settings?.overlay_settings).toMatchObject({ width: "25%" });
  const b = await mux.video.assets.create({
    inputs: [{ url: "https://videos.example.test/source.mp4" }, overlay] as any,
  });
  owned.push(b.id);
  expect((await row(b.id)).input_info[1].settings.overlay_settings.width).toBe(
    "25%",
  );
});
it("rejects invalid fields, numeric values, private sources and too many images before creation", async () => {
  for (const patch of [
    { width: "0%" },
    { width: "401%" },
    { width: 30 },
    { height: "-1px" },
    { opacity: "101%" },
    { opacity: "0.5" },
    { horizontal_margin: "10;movie=evil" },
    { vertical_align: "center" },
    { unknown: true },
  ])
    await expect(
      create({
        inputs: [
          { url: "https://videos.example.test/source.mp4" },
          { ...overlay, overlay_settings: patch },
        ],
      }),
    ).rejects.toMatchObject({ status: 400 });
  for (const url of [
    "http://127.0.0.1/logo.png",
    "https://user:pass@images.example/logo.png",
  ])
    await expect(
      create({
        inputs: [
          { url: "https://videos.example.test/source.mp4" },
          { ...overlay, url },
        ],
      }),
    ).rejects.toMatchObject({ status: 400 });
  await expect(create({ inputs: [overlay] })).rejects.toMatchObject({
    status: 400,
  });
  await expect(
    create({
      inputs: [
        { url: "https://videos.example.test/source.mp4" },
        ...Array(6).fill(overlay),
      ],
    }),
  ).rejects.toMatchObject({ status: 400 });
});
it("persists native/direct upload settings and conflicts if idempotent native overlay changes", async () => {
  const body = {
      filename: "source.mp4",
      sizeBytes: 10,
      contentType: "video/mp4",
      title: "Marked",
      overlays: [overlay],
    },
    key = randomUUID(),
    headers = { ...native, "idempotency-key": key };
  const r = await app.inject({
    method: "POST",
    url: "/v1/uploads",
    headers,
    payload: body,
  });
  expect(r.statusCode, r.body).toBe(201);
  const u = r.json();
  owned.push(u.assetId);
  expect(
    (
      await app.inject({ url: `/v1/uploads/${u.uploadId}`, headers: native })
    ).json().overlays,
  ).toEqual([overlay]);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/v1/uploads",
        headers,
        payload: { ...body, overlays: [] },
      })
    ).statusCode,
  ).toBe(409);
  const direct = await sdk.uploads.create({
    cors_origin: "*",
    new_asset_settings: settings,
  });
  await pool.query("DELETE FROM direct_uploads WHERE id=$1", [direct.id]);
  expect(direct.id).toBeTruthy();
});
async function retained(id: string) {
  const { uploadFile } = await import(
    "../packages/core/infrastructure/storage.js"
  );
  const key = `assets/${id}/source`;
  await uploadFile(key, join(dir, "source.mp4"));
  await pool.query(
    "UPDATE assets SET source_url=NULL,source_key=$2,source_ingested_at=now(),source_size=$3 WHERE id=$1",
    [id, key, (await stat(join(dir, "source.mp4"))).size],
  );
}
async function pixel(path: string, x: number, y: number) {
  const { execFile } = await import("node:child_process"),
    { promisify } = await import("node:util"),
    { config } = await import("../packages/core/infrastructure/config.js");
  const { stdout } = await promisify(execFile)(
    config.ffmpeg,
    [
      "-v",
      "error",
      "-i",
      path,
      "-vf",
      `format=rgb24,crop=1:1:${x}:${y}`,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer" },
  );
  return [...stdout];
}
it("publishes a watermarked canonical source and clip inheritance without another image download", async () => {
  const a = await create();
  await retained(a.id);
  await processAsset(a.id);
  const asset = await row(a.id);
  expect(asset.status).toBe("ready");
  expect(asset.source_key).not.toBe(`assets/${a.id}/source`);
  const { downloadObject } = await import(
    "../packages/core/infrastructure/storage.js"
  );
  const path = join(dir, "canonical.mp4");
  await downloadObject(asset.source_key, path);
  const p = await pixel(path, 250, 150);
  expect(p[0]).toBeGreaterThan(180);
  expect(p[2]).toBeLessThan(80);
  expect((await pixel(path, 20, 20))[2]).toBeGreaterThan(180);
  const clip = await sdk.assets.create({
    inputs: [{ url: `mux://assets/${a.id}`, start_time: 0, end_time: 1 }],
    playback_policies: ["public"],
  });
  owned.push(clip.id);
  await processAsset(clip.id, async () => {
    throw Error("Inherited watermark must not refetch");
  });
  const child = await row(clip.id);
  expect(child.status).toBe("ready");
  await downloadObject(child.source_key, join(dir, "clip.mp4"));
  expect((await pixel(join(dir, "clip.mp4"), 250, 150))[0]).toBeGreaterThan(
    180,
  );
  expect(JSON.stringify(await sdk.assets.retrieve(a.id))).not.toContain(
    "private=source",
  );
});
it("rejects a stale worker after overlay fetch and does not publish transformed source", async () => {
  const a = await create();
  await retained(a.id);
  await processAsset(a.id, async (address, path) => {
    const n = await load(address, path);
    await pool.query(
      "UPDATE assets SET status='deleting',generation=generation+1 WHERE id=$1",
      [a.id],
    );
    return n;
  });
  const asset = await row(a.id);
  expect(asset.status).toBe("deleting");
  expect(asset.source_key).toBe(`assets/${a.id}/source`);
  expect(asset.output_prefix).toBeNull();
});
it("fails permanently on a non-image overlay and never marks the asset ready", async () => {
  const a = await create();
  await retained(a.id);
  await processAsset(a.id, async (_address, path) => {
    await copyFile(join(dir, "source.mp4"), path);
    return (await stat(path)).size;
  });
  const asset = await row(a.id);
  expect(asset.status).toBe("errored");
  expect(asset.source_key).toBe(`assets/${a.id}/source`);
  expect(asset.output_prefix).toBeNull();
});
it("treats legacy null input history as an upload without overlays", async () => {
  const r = await app.inject({
    method: "POST",
    url: "/v1/uploads",
    headers: { ...native, "idempotency-key": randomUUID() },
    payload: {
      filename: "legacy.mp4",
      sizeBytes: 1,
      contentType: "video/mp4",
      title: "Legacy",
    },
  });
  const u = r.json();
  owned.push(u.assetId);
  await pool.query("UPDATE assets SET input_info=NULL WHERE id=$1", [
    u.assetId,
  ]);
  const current = await app.inject({
    url: `/v1/uploads/${u.uploadId}`,
    headers: native,
  });
  expect(current.statusCode, current.body).toBe(200);
  expect(current.json().overlays).toEqual([]);
});

it("retries from the original after composition failure without applying opacity twice", async () => {
  const a = await create({
    inputs: [
      { url: "https://videos.example.test/source.mp4" },
      {
        ...overlay,
        overlay_settings: { ...overlay.overlay_settings, opacity: "50%" },
      },
    ],
  });
  await retained(a.id);
  faults.encode = true;
  try {
    await expect(processAsset(a.id)).rejects.toThrow("Transient encoder fault");
  } finally {
    faults.encode = false;
  }
  expect((await row(a.id)).source_key).toBe(`assets/${a.id}/source`);
  await processAsset(a.id, load, 1);
  const asset = await row(a.id);
  expect(asset.status).toBe("ready");
  const { downloadObject } = await import(
    "../packages/core/infrastructure/storage.js"
  );
  const path = join(dir, "retry.mp4");
  await downloadObject(asset.source_key, path);
  const p = await pixel(path, 250, 150);
  expect(p[0]).toBeGreaterThan(95);
  expect(p[0]).toBeLessThan(165);
  expect(p[2]).toBeGreaterThan(95);
});
it("keeps the watermark in real HLS/static/master derivatives and counts only accepted primary bytes", async () => {
  const direct = await sdk.uploads.create({
    cors_origin: "*",
    new_asset_settings: {
      inputs: [overlay] as any,
      master_access: "temporary",
      static_renditions: [{ resolution: "highest" }],
      playback_policies: ["public"],
    },
  });
  const source = await readFile(join(dir, "source.mp4"));
  const { uploadFile: send } = await import("../packages/sdk/src/upload.js");
  const target = new URL(direct.url!);
  target.host = `127.0.0.1:${(app.server.address() as { port: number }).port}`;
  await send(target.href, new Uint8Array(source));
  const current = await sdk.uploads.retrieve(direct.id),
    id = current.asset_id!;
  owned.push(id);
  await processAsset(id);
  const asset = await row(id);
  expect(asset.status).toBe("ready");
  expect(
    (
      await pool.query(
        "SELECT accepted_bytes FROM video_ingest_receipts WHERE asset_id=$1",
        [id],
      )
    ).rows[0].accepted_bytes,
  ).toBe(String(source.length));
  const { downloadObject } = await import(
    "../packages/core/infrastructure/storage.js"
  );
  const segment = asset.output_files.find((f: string) => f.endsWith(".m4s"));
  expect(segment).toBeTruthy();
  const hls = join(dir, "watermarked-hls.mp4"),
    init = join(dir, "hls-init.mp4"),
    media = join(dir, "hls-segment.m4s");
  await downloadObject(
    asset.output_prefix + "/" + segment.replace(/[^/]+$/, "init.mp4"),
    init,
  );
  await downloadObject(asset.output_prefix + "/" + segment, media);
  await writeFile(
    hls,
    Buffer.concat([await readFile(init), await readFile(media)]),
  );
  expect((await pixel(hls, 250, 150))[0]).toBeGreaterThan(180);
  const rendition = (
    await pool.query("SELECT * FROM static_renditions WHERE asset_id=$1", [id])
  ).rows[0];
  await (
    await import("../apps/worker/src/jobs/renditions.js")
  ).processRendition({
    data: { renditionId: rendition.id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as any);
  const ready = (
    await pool.query("SELECT * FROM static_renditions WHERE id=$1", [
      rendition.id,
    ])
  ).rows[0];
  expect(ready.status).toBe("ready");
  const path = join(dir, "download.mp4");
  await downloadObject(ready.output_prefix + "/" + ready.name, path);
  expect((await pixel(path, 250, 150))[0]).toBeGreaterThan(180);
  const master = (
    await pool.query("SELECT * FROM master_exports WHERE asset_id=$1", [id])
  ).rows[0];
  await (
    await import("../apps/worker/src/jobs/master.js")
  ).processMaster({
    data: { exportId: master.id, generation: master.generation },
    retryCount: 0,
    retryLimit: 2,
  } as any);
  const readyMaster = (
    await pool.query("SELECT * FROM master_exports WHERE id=$1", [master.id])
  ).rows[0];
  expect(readyMaster.status).toBe("ready");
  const masterPath = join(dir, "watermarked-master.mp4");
  await downloadObject(readyMaster.output_prefix + "/master.mp4", masterPath);
  expect((await pixel(masterPath, 250, 150))[0]).toBeGreaterThan(180);
});

it("preserves inherited audio input history and track identity alongside images", async () => {
  const a = await create(),
    audio = {
      type: "audio",
      language_code: "es",
      url: "https://audio.example.test/es.wav",
    },
    trackId = randomUUID();
  const db = await pool.connect();
  try {
    await (
      await import("../packages/core/assets/inputs.js")
    ).recordInitialInputs(db, a.id, {}, [audio], [trackId], [
      audio,
      overlay,
    ] as any);
  } finally {
    db.release();
  }
  const inputs = (await row(a.id)).input_info;
  expect(inputs[1]).toMatchObject({ settings: audio, track_id: trackId });
  expect(inputs[2].settings).toEqual(overlay);
});
