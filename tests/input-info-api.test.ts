import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWithMetadata } from "pg-boss";
import Mux from "@mux/ts";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { deletePrefix, s3 } from "../packages/core/infrastructure/storage.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { buildApp } from "../apps/api/src/app.js";
import { processEncoding, processCleanup } from "../apps/worker/src/index.js";
import { processTrack } from "../apps/worker/src/jobs/tracks.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
const app = await buildApp(),
  tenants = [randomUUID(), randomUUID()],
  secrets = tenants.map(() => randomBytes(24).toString("hex")),
  tokens = tenants.map(() => randomUUID()),
  job = <T>(data: T) =>
    ({ data, retryCount: 0, retryLimit: 2 }) as JobWithMetadata<T>;
const address = "https://example.com/source.mp4?reference=input-fixture",
  caption = "https://example.com/caption.srt?reference=caption-fixture";
let clients: Mux[], dir: string, source: string;
beforeAll(async () => {
  for (const [i, id] of tenants.entries()) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Input info test",
    ]);
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [tokens[i], hashSecret(secrets[i]), id, ["video:read", "video:write"]],
    );
  }
  const baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  clients = tenants.map(
    (_, i) =>
      new Mux({
        baseURL,
        tokenId: tokens[i],
        tokenSecret: secrets[i],
        maxRetries: 0,
      }),
  );
  dir = await mkdtemp(join(tmpdir(), "input-info-api-"));
  source = join(dir, "source.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=blue:size=2560x1440:rate=24",
    "-f",
    "lavfi",
    "-i",
    "sine=sample_rate=44100",
    "-t",
    "2",
    "-ac",
    "2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "2",
    "-c:a",
    "aac",
    source,
  ]);
});
afterAll(async () => {
  const ids = (
    await pool.query("SELECT id FROM assets WHERE tenant_id=ANY($1::uuid[])", [
      tenants,
    ])
  ).rows.map((r) => r.id);
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query(
    "DELETE FROM direct_uploads WHERE tenant_id=ANY($1::uuid[])",
    [tenants],
  );
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
  await app.close();
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
async function encode(id: string, file = source) {
  await processEncoding(
    job({ assetId: id, generation: 1 }),
    async (_url, path) => {
      await copyFile(file, path);
      return (await readFile(file)).length;
    },
  );
  expect((await clients[0].video.assets.retrieve(id)).status).toBe("ready");
}
it("SDK returns input settings while preparing without leaking source URLs into asset snapshots", async () => {
  const asset = await clients[0].video.assets.create({
    inputs: [
      { url: address },
      {
        url: caption,
        type: "text",
        text_type: "subtitles",
        language_code: "es",
        name: "Español",
      },
    ],
  });
  const inputs = await clients[0].video.assets.retrieveInputInfo(asset.id!);
  expect(inputs.map((i) => i.settings?.url)).toEqual([address, caption]);
  expect(inputs.every((i) => i.file === undefined)).toBe(true);
  expect(
    JSON.stringify(await clients[0].video.assets.retrieve(asset.id!)).includes(
      "input-fixture",
    ),
  ).toBe(false);
  const events = (
    await pool.query("SELECT payload FROM webhook_events WHERE tenant_id=$1", [
      tenants[0],
    ])
  ).rows;
  expect(JSON.stringify(events).includes("caption-fixture")).toBe(false);
  await expect(
    clients[1].video.assets.retrieveInputInfo(asset.id!),
  ).rejects.toMatchObject({ status: 404 });
  await pool.query("UPDATE assets SET mux_managed=false WHERE id=$1", [
    asset.id,
  ]);
  await expect(
    clients[0].video.assets.retrieveInputInfo(asset.id!),
  ).rejects.toMatchObject({ status: 404 });
});
it("SDK source information survives ingest and caption processing and describes original rather than HLS dimensions", async () => {
  const asset = await clients[0].video.assets.create({
    inputs: [
      { url: address },
      {
        url: caption,
        type: "text",
        text_type: "subtitles",
        language_code: "es",
        name: "Español",
      },
    ],
    max_resolution_tier: "1080p",
  });
  await encode(asset.id!);
  const track = (
    await pool.query("SELECT id FROM text_tracks WHERE asset_id=$1", [asset.id])
  ).rows[0];
  await processTrack(
    job({ trackId: track.id, generation: 1 }),
    async (_url, path) => {
      await writeFile(path, "1\n00:00:00,000 --> 00:00:01,900\nTexto\n");
      return 48;
    },
  );
  const inputs = await clients[0].video.assets.retrieveInputInfo(asset.id!);
  expect(inputs[0]).toMatchObject({
    settings: { url: address },
    file: {
      container_format: "mp4",
      tracks: [
        {
          type: "video",
          encoding: "h.264",
          width: 2560,
          height: 1440,
          frame_rate: 24,
        },
        { type: "audio", encoding: "aac", sample_rate: 44100, channels: 2 },
      ],
    },
  });
  expect(inputs[1]).toMatchObject({
    settings: { url: caption },
    file: { container_format: "srt" },
  });
  expect(inputs.some((i) => "track_id" in i)).toBe(false);
  const output = await clients[0].video.assets.retrieve(asset.id!);
  expect(output.tracks!.find((t) => t.type === "video")).toMatchObject({
    max_width: 1920,
    max_height: 1080,
  });
  const clip = await clients[0].video.assets.create({
    inputs: [
      { url: `mux://assets/${asset.id}`, start_time: 0.5, end_time: 1.5 },
    ],
  });
  const clipInputs = await clients[0].video.assets.retrieveInputInfo(clip.id!);
  expect(clipInputs[0].settings).toMatchObject({
    url: `mux://assets/${asset.id}`,
    start_time: 0.5,
    end_time: 1.5,
  });
  expect(clipInputs[1]?.settings).toMatchObject({
    type: "text",
    text_type: "subtitles",
    language_code: "es",
    name: "Español",
  });
  expect(clipInputs[1]?.settings?.url).toBeUndefined();
  await encode(clip.id!);
  expect(
    (await clients[0].video.assets.retrieveInputInfo(clip.id!))[0].file
      ?.tracks?.[0].duration,
  ).toBeCloseTo(1, 1);
  await clients[0].video.assets.delete(asset.id!);
  await processCleanup(job({ assetId: asset.id!, generation: 2 }));
  await expect(
    clients[0].video.assets.retrieveInputInfo(asset.id!),
  ).rejects.toMatchObject({ status: 404 });
  expect(
    (await pool.query("SELECT input_info FROM assets WHERE id=$1", [asset.id]))
      .rows[0].input_info,
  ).toBeNull();
}, 60000);
it("legacy retained-source inspection caches actual audio-only metadata with no reconstructed URL", async () => {
  const audio = join(dir, "mono.wav");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=sample_rate=44100",
    "-t",
    "1",
    "-c:a",
    "pcm_s16le",
    audio,
  ]);
  const asset = await clients[0].video.assets.create({
    inputs: [{ url: "https://example.com/mono.wav", type: "audio" }],
  });
  await encode(asset.id!, audio);
  await pool.query("UPDATE assets SET input_info=NULL WHERE id=$1", [asset.id]);
  const inputs = await clients[0].video.assets.retrieveInputInfo(asset.id!);
  expect(inputs).toMatchObject([
    {
      file: {
        container_format: "wav",
        tracks: [
          {
            type: "audio",
            channels: 1,
            sample_rate: 44100,
            sample_size: 16,
            encoding: "pcm_s16le",
          },
        ],
      },
    },
  ]);
  expect(inputs[0].settings?.url).toBeUndefined();
  expect(inputs[0].file!.tracks).toHaveLength(1);
  expect(
    (await pool.query("SELECT input_info FROM assets WHERE id=$1", [asset.id]))
      .rows[0].input_info[0].file,
  ).toEqual(inputs[0].file);
  const retained = (
    await pool.query("SELECT source_key FROM assets WHERE id=$1", [asset.id])
  ).rows[0].source_key;
  await deletePrefix(retained);
  expect(await clients[0].video.assets.retrieveInputInfo(asset.id!)).toEqual(
    inputs,
  );
}, 60000);
it("SDK direct upload records its inputs without exposing the capability URL", async () => {
  const upload = await clients[0].video.uploads.create({
    cors_origin: "*",
    new_asset_settings: {
      inputs: [
        {},
        {
          url: caption,
          type: "text",
          text_type: "subtitles",
          language_code: "es",
          name: "Español",
        },
      ],
    },
  });
  const url = new URL(upload.url!);
  const received = await app.inject({
    method: "PUT",
    url: url.pathname + url.search,
    headers: { "content-type": "video/mp4" },
    payload: await readFile(source),
  });
  expect(received.statusCode).toBe(200);
  const assetId = (await clients[0].video.uploads.retrieve(upload.id!))
    .asset_id!;
  const preparing = await clients[0].video.assets.retrieveInputInfo(assetId);
  expect(preparing[0]).toEqual({ settings: {} });
  expect(preparing[1].settings?.url).toBe(caption);
  expect(JSON.stringify(preparing).includes(url.search)).toBe(false);
  await processEncoding(job({ assetId, generation: 1 }));
  expect(
    (await clients[0].video.assets.retrieveInputInfo(assetId))[0].file,
  ).toMatchObject({
    container_format: "mp4",
    tracks: [
      { type: "video", width: 2560, height: 1440 },
      { type: "audio", channels: 2 },
    ],
  });
  const track = (
    await pool.query("SELECT id FROM text_tracks WHERE asset_id=$1", [assetId])
  ).rows[0];
  await processTrack(
    job({ trackId: track.id, generation: 1 }),
    async (_url, path) => {
      const text = "\uFEFFWEBVTT\n\n00:00:00.000 --> 00:00:01.900\nTexto\n";
      await writeFile(path, text);
      return Buffer.byteLength(text);
    },
  );
  expect(
    (await clients[0].video.assets.retrieveInputInfo(assetId))[1].file
      ?.container_format,
  ).toBe("webvtt");
}, 60000);
it("deletion during retained-source inspection fences a late descriptor publication", async () => {
  const asset = await clients[0].video.assets.create({
    inputs: [{ url: address }],
  });
  await encode(asset.id!);
  await pool.query("UPDATE assets SET input_info=NULL WHERE id=$1", [asset.id]);
  const row = (
    await pool.query("SELECT source_key FROM assets WHERE id=$1", [asset.id])
  ).rows[0];
  let release = () => {},
    entered!: () => void;
  const gate = new Promise<void>((r) => {
      release = r;
    }),
    started = new Promise<void>((r) => {
      entered = r;
    }),
    send = s3.send.bind(s3) as (...args: any[]) => Promise<any>;
  const spy = vi.spyOn(s3, "send").mockImplementation((...args: any[]) => {
    if (
      args[0] instanceof GetObjectCommand &&
      args[0].input.Key === row.source_key
    ) {
      entered();
      return gate.then(() => send(...args));
    }
    return send(...args);
  });
  try {
    const result = Promise.allSettled([
      clients[0].video.assets.retrieveInputInfo(asset.id!),
    ]);
    await started;
    await clients[0].video.assets.delete(asset.id!);
    release();
    const outcome = (await result)[0];
    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") expect(outcome.reason.status).toBe(404);
    expect(
      (
        await pool.query("SELECT input_info FROM assets WHERE id=$1", [
          asset.id,
        ])
      ).rows[0].input_info,
    ).toBeNull();
  } finally {
    release();
    spy.mockRestore();
    await processCleanup(job({ assetId: asset.id!, generation: 2 }));
  }
}, 60000);
