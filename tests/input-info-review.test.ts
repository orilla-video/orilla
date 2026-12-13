import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { pool } from "../packages/core/infrastructure/db.js";
import {
  uploadFile,
  deletePrefix,
  s3,
} from "../packages/core/infrastructure/storage.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  probeSource,
  runMediaProcess,
} from "../packages/media/processing/encode.js";
const tenant = randomUUID(),
  token = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  app = await buildApp();
let dir: string, file: string, sdk: Mux;
beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Input info review",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [token, hashSecret(secret), tenant, ["video:read"]],
  );
  sdk = new Mux({
    tokenId: token,
    tokenSecret: secret,
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    maxRetries: 0,
  });
  dir = await mkdtemp(join(tmpdir(), "input-info-review-"));
  file = join(dir, "source.mkv");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=blue:size=320x240:rate=24:duration=2",
    "-f",
    "lavfi",
    "-i",
    "sine=sample_rate=48000:duration=0.5",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "2",
    "-c:a",
    "aac",
    file,
  ]);
});
afterAll(async () => {
  const rows = (
    await pool.query("SELECT id FROM assets WHERE tenant_id=$1", [tenant])
  ).rows;
  for (const r of rows) await deletePrefix(`assets/${r.id}/`);
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await app.close();
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
it("input tracks with unreported durations do not inherit the longer container duration", async () => {
  const raw = JSON.parse(
    await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-show_streams",
      "-show_format",
      "-of",
      "json",
      file,
    ]),
  );
  expect(
    raw.streams.every((s: { duration?: string }) => s.duration === undefined),
  ).toBe(true);
  expect(Number(raw.format.duration)).toBeGreaterThan(1.9);
  const source = await probeSource(file);
  expect(source.inputFile.tracks).toHaveLength(2);
  expect(source.inputFile.tracks!.map((t) => t.duration)).toEqual([
    undefined,
    undefined,
  ]);
});
it("distinct legacy SDK inspections admit two sources queue eight and reject excess work", async () => {
  const ids = Array.from({ length: 11 }, () => randomUUID()),
    keys = new Set(ids.map((id) => `assets/${id}/source`)),
    size = (await readFile(file)).length;
  for (const id of ids) {
    const key = `assets/${id}/source`;
    await pool.query(
      "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,mux_managed) VALUES($1,$2,$3,'Legacy inspection','source.mkv','ready',$4,$5,true)",
      [id, tenant, randomUUID(), key, size],
    );
    await uploadFile(key, file);
  }
  let release = () => {},
    metadataRead!: () => void,
    downloads = 0;
  const gate = new Promise<void>((r) => {
      release = r;
    }),
    lookupsDone = new Promise<void>((r) => {
      metadataRead = r;
    }),
    lookedUp = new Set<string>(),
    outcomes: { status: number }[] = [];
  const send = s3.send.bind(s3) as (...args: any[]) => Promise<any>,
    query = pool.query.bind(pool) as (...args: any[]) => Promise<any>;
  const sourceSpy = vi
    .spyOn(s3, "send")
    .mockImplementation((...args: any[]) => {
      if (
        args[0] instanceof GetObjectCommand &&
        typeof args[0].input.Key === "string" &&
        keys.has(args[0].input.Key)
      ) {
        downloads++;
        return gate.then(() => send(...args));
      }
      return send(...args);
    });
  const querySpy = vi
    .spyOn(pool, "query")
    .mockImplementation((...args: any[]) =>
      query(...args).then((result) => {
        const row = result.rows?.[0];
        if (row?.source_key && keys.has(row.source_key)) {
          lookedUp.add(row.id);
          if (lookedUp.size === 11) metadataRead();
        }
        return result;
      }),
    );
  const pending = Promise.all(
    ids.map((id) =>
      sdk.video.assets.retrieveInputInfo(id).then(
        () => {
          outcomes.push({ status: 200 });
        },
        (e) => {
          outcomes.push({ status: e.status });
        },
      ),
    ),
  );
  try {
    await lookupsDone;
    await new Promise<void>((r) => setImmediate(r));
    expect(downloads).toBe(2);
    await expect
      .poll(() => outcomes.filter((r) => r.status === 429).length, {
        timeout: 5000,
      })
      .toBe(1);
    release();
    await pending;
    expect(outcomes.filter((r) => r.status === 200)).toHaveLength(10);
    expect(downloads).toBe(10);
  } finally {
    release();
    await pending;
    sourceSpy.mockRestore();
    querySpy.mockRestore();
  }
}, 60000);
