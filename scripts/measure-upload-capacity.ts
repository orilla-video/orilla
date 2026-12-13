/** Local-only disposable transport/combined media measurement. */
import { createReadStream } from "node:fs";
import { measureMediaWorkload } from "./capacity/media-workload.js";
import {
  capacityDatabaseUrl,
  capacityProfile,
  capacityOperationSignal,
} from "./capacity/media-cohorts.js";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  writeFile,
  appendFile,
  rm,
  statfs,
} from "node:fs/promises";
import { resolve, join } from "node:path";
import { Readable } from "node:stream";
import pg from "pg";
import {
  S3Client,
  CreateBucketCommand,
  ListPartsCommand,
  CompleteMultipartUploadCommand,
  HeadObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";

const execute = promisify(execFile),
  MiB = 1024 ** 2;
const local = JSON.parse(await readFile(".local/runtime.json", "utf8"));
const databaseUrl = capacityDatabaseUrl(local.DATABASE_URL);
const profile = capacityProfile(process.argv.slice(2));
const selection = "--profile=" + profile.selection;
const mediaProfile = profile.media;
const transfer = { active: 0 };
const stop = new AbortController();
let interrupted: "SIGINT" | "SIGTERM" | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    interrupted = signal;
    stop.abort();
  });
const operationSignal = capacityOperationSignal(profile.sustained, stop.signal);
const disk = await statfs(".");
if (disk.bavail * disk.bsize < 20 * 1024 ** 3)
  throw new Error("At least 20 GiB free space required.");
const run = "orillacapacity" + randomBytes(6).toString("hex");
const directory = resolve(".local/upload-capacity", run);
await mkdir(directory, { recursive: true, mode: 0o700 });
const databaseBounds = {
  connectionTimeoutMillis: 3000,
  statement_timeout: 8000,
  query_timeout: 10000,
};
const admin = new pg.Pool({
  connectionString: databaseUrl.href,
  ...databaseBounds,
});
databaseUrl.pathname = "/" + run;
let db: pg.Pool | undefined,
  api: ChildProcess | undefined,
  base = "";
let s3: S3Client | undefined,
  createdDb = false,
  createdContainer = false;
const apiKey = randomBytes(32).toString("hex"),
  tenant = randomUUID();
const accessKey = randomBytes(12).toString("hex"),
  secretKey = randomBytes(32).toString("hex");
const bucket = "capacity";
const evidence: Record<string, unknown> = {
  recorded_at: new Date().toISOString(),
  source_commit: (await execute("git", ["rev-parse", "HEAD"])).stdout.trim(),
  scope: profile.sustained
    ? "Local sustained cohorts on one worker/storage/database; no production capacity claim"
    : mediaProfile
      ? "Local concurrent uploads with real encoding; no production capacity claim"
      : "Local native multipart transport; no encoding/production capacity claim",
  runtime: {
    node: process.version,
    postgres: "17",
    seaweedfs: "4.48",
    seaweedfs_image:
      "docker.io/chrislusf/seaweedfs:4.48@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d",
    storage_memory_limit: "1 GiB",
    storage_cpu_limit: 2,
    go_memory_limit: "768MiB",
  },
  profiles: [],
  runner_sha256: createHash("sha256")
    .update(await readFile("scripts/measure-upload-capacity.ts"))
    .digest("hex"),
};
let stage = "setup";
let apiPeakRssKiB = 0,
  clientPeakRssBytes = 0;
const latency: number[] = [];
let healthFailures = 0,
  sampling = false;
class MeasurementError extends Error {}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new MeasurementError(message);
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function command(args: string[], timeoutMs = 30_000) {
  try {
    return (
      await execute("podman", args, { timeout: timeoutMs })
    ).stdout.trim();
  } catch {
    throw new Error("Local container command failed; credentials suppressed.");
  }
}
async function stopApi() {
  const child = api;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await exited;
  } finally {
    clearTimeout(timeout);
    api = undefined;
  }
}
async function startApi(endpoint: string) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
    import { buildApp } from './apps/api/src/app.ts';
    import { pool } from './packages/core/infrastructure/db.ts';
    import { startQueue, boss } from './packages/core/infrastructure/queue.ts';
    import { dispatchOutbox } from './apps/api/src/modules/uploads/outbox.ts';
    if (${mediaProfile}) await startQueue();
    let dispatching=false;
    const timer=${mediaProfile} ? setInterval(async()=>{
      if(dispatching)return;dispatching=true;
      try{await dispatchOutbox()}catch{console.error('Local outbox dispatch failed')}finally{dispatching=false}
    },500):undefined;
    const app=await buildApp();
    const address=await app.listen({host:'127.0.0.1',port:0});
    console.log(JSON.stringify({address}));
    process.on('SIGTERM',async()=>{clearInterval(timer);while(dispatching)await new Promise(r=>setTimeout(r,20));await app.close();if(${mediaProfile})await boss.stop();await pool.end();process.exit(0)});
  `,
    ],
    {
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl.href,
        S3_ENDPOINT: endpoint,
        S3_PUBLIC_ENDPOINT: endpoint,
        S3_BUCKET: bucket,
        S3_ACCESS_KEY: accessKey,
        S3_SECRET_KEY: secretKey,
        SIGNING_SECRET: randomBytes(32).toString("hex"),
        SMTP_HOST: "",
        SMTP_FROM: "",
        SMTP_USER: "",
        SMTP_PASSWORD: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  api = child;
  let output = "";
  child.stdout!.on("data", (chunk) => {
    output += chunk;
  });
  // No secret-bearing stderr is printed or retained in the public evidence.
  child.stderr!.on("data", (data) => {
    void appendFile(join(directory, "api-stderr.log"), data, { mode: 0o600 });
  });
  for (let n = 0; n < 200; n++) {
    operationSignal.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error("Isolated API startup failed.");
    const match = output.match(/\{"address":"(http:\/\/127\.0\.0\.1:\d+)"\}/);
    if (match) {
      base = match[1];
      return;
    }
    await pause(100);
  }
  throw new Error("Isolated API startup timed out.");
}
async function request(path: string, payload?: unknown, expected = 200) {
  const response = await fetch(base + path, {
    method: payload === undefined ? "GET" : "POST",
    headers: {
      authorization: "Bearer " + apiKey,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.any([operationSignal, AbortSignal.timeout(30_000)]),
    redirect: "error",
  });
  check(
    response.status === expected,
    `Unexpected HTTP ${response.status} at ${path.split("/").slice(0, 3).join("/")}`,
  );
  return response.json();
}
async function sample() {
  if (sampling) return;
  sampling = true;
  try {
    clientPeakRssBytes = Math.max(
      clientPeakRssBytes,
      process.memoryUsage().rss,
    );
    if (api?.pid) {
      const status = await readFile(`/proc/${api.pid}/status`, "utf8");
      apiPeakRssKiB = Math.max(
        apiPeakRssKiB,
        Number(status.match(/VmHWM:\s+(\d+)/)?.[1] ?? 0),
      );
    }
    const start = performance.now();
    const response = await fetch(base + "/health/ready", {
      signal: AbortSignal.any([operationSignal, AbortSignal.timeout(3000)]),
    });
    await response.arrayBuffer();
    if (response.ok) latency.push(performance.now() - start);
    else healthFailures++;
  } catch {
    healthFailures++;
  } finally {
    sampling = false;
  }
}
type Session = {
  assetId: string;
  uploadId: string;
  key: string;
  s3UploadId: string;
  partSize: number;
  sizeBytes: number;
};
const chunk = randomBytes(64 * 1024);
const hashBytes = (size: number) => {
  const hash = createHash("sha256");
  for (let n = 0; n < size; n += chunk.length)
    hash.update(chunk.subarray(0, Math.min(chunk.length, size - n)));
  return hash.digest("hex");
};
function body(bytes: number) {
  return Readable.from(
    (async function* () {
      for (let n = 0; n < bytes; n += chunk.length)
        yield chunk.subarray(0, Math.min(chunk.length, bytes - n));
    })(),
  );
}
async function upload(
  size: number,
  expectedHash: string,
  restartEndpoint?: string,
  file?: string,
) {
  const start = performance.now();
  const u: Session = await request(
    "/v1/uploads",
    {
      filename: file ? "capacity.mp4" : "capacity.bin",
      title: file
        ? "Disposable combined media measurement"
        : "Disposable transport measurement",
      contentType: file ? "video/mp4" : "application/octet-stream",
      sizeBytes: size,
    },
    201,
  );
  let parts: { PartNumber: number; ETag: string }[] = [];
  let resumedParts = 0;
  for (let n = 1; n <= Math.ceil(size / u.partSize); n++) {
    const sign = await request(`/v1/uploads/${u.uploadId}/sign`, {
      method: "PUT",
      key: u.key,
      uploadId: u.s3UploadId,
      partNumber: n,
    });
    const bytes = Math.min(u.partSize, size - (n - 1) * u.partSize);
    transfer.active++;
    let response: Response;
    try {
      response = await fetch(sign.url, {
        method: "PUT",
        body: (file
          ? createReadStream(file, {
              start: (n - 1) * u.partSize,
              end: (n - 1) * u.partSize + bytes - 1,
            })
          : body(bytes)) as unknown as BodyInit,
        duplex: "half",
        headers: { "content-length": String(bytes) },
        signal: AbortSignal.any([
          operationSignal,
          AbortSignal.timeout(120_000),
        ]),
        redirect: "error",
      } as RequestInit);
      await response.arrayBuffer();
    } finally {
      transfer.active--;
    }
    check(
      response.ok && response.headers.get("etag"),
      "S3 multipart write failed.",
    );
    parts.push({ PartNumber: n, ETag: response.headers.get("etag")! });
    if (restartEndpoint && n === 100) {
      await stopApi();
      await startApi(restartEndpoint);
      const resumed: Session = await request(
        `/v1/uploads/${u.uploadId}/prepare`,
        {},
        200,
      );
      check(
        resumed.uploadId === u.uploadId && resumed.s3UploadId === u.s3UploadId,
        "Resume changed multipart identity.",
      );
      const listed = await s3!.send(
        new ListPartsCommand({
          Bucket: bucket,
          Key: u.key,
          UploadId: u.s3UploadId,
        }),
        { abortSignal: operationSignal },
      );
      check(
        !listed.IsTruncated && listed.Parts?.length === 100,
        "Persisted parts did not survive API restart.",
      );
      parts = listed.Parts.map((p) => ({
        PartNumber: p.PartNumber!,
        ETag: p.ETag!,
      }));
      resumedParts = parts.length;
      console.log("5-GiB profile: API restarted; 100 stored parts recovered.");
    }
    if (restartEndpoint && n % 40 === 0)
      console.log(
        `5-GiB profile: ${n}/${Math.ceil(size / u.partSize)} parts stored.`,
      );
  }
  await s3!.send(
    new CompleteMultipartUploadCommand({
      Bucket: bucket,
      Key: u.key,
      UploadId: u.s3UploadId,
      MultipartUpload: { Parts: parts },
    }),
    { abortSignal: operationSignal },
  );
  await request(`/v1/uploads/${u.uploadId}/complete`, {}, 202);
  const uploadMs = performance.now() - start;
  const head = await s3!.send(
    new HeadObjectCommand({ Bucket: bucket, Key: u.key }),
    { abortSignal: operationSignal },
  );
  check(head.ContentLength === size, "Final object length mismatch.");
  const object = await s3!.send(
    new GetObjectCommand({ Bucket: bucket, Key: u.key }),
    { abortSignal: operationSignal },
  );
  const hash = createHash("sha256");
  let received = 0;
  for await (const data of object.Body as Readable) {
    operationSignal.throwIfAborted();
    received += data.length;
    hash.update(data);
  }
  check(
    received === size && hash.digest("hex") === expectedHash,
    "Final object SHA256 mismatch.",
  );
  const durable = await db!.query(
    `SELECT
    (SELECT count(*)::int FROM job_outbox WHERE asset_id=$1 AND kind='encode') jobs,
    (SELECT count(*)::int FROM video_ingest_receipts WHERE asset_id=$1 AND accepted_bytes=$2) receipts,
    (SELECT status FROM assets WHERE id=$1) status`,
    [u.assetId, size],
  );
  check(
    durable.rows[0].jobs === 1 &&
      durable.rows[0].receipts === 1 &&
      (durable.rows[0].status === "processing" ||
        (mediaProfile && durable.rows[0].status === "ready")),
    "Missing durable processing admission.",
  );
  return {
    ...(mediaProfile ? { asset_id: u.assetId } : {}),
    bytes: size,
    parts: parts.length,
    resumed_parts: resumedParts,
    upload_ms: Math.round(uploadMs),
    upload_mib_s: Number((size / MiB / (uploadMs / 1000)).toFixed(2)),
    sha256: expectedHash,
    verified_readback_bytes: received,
    durable_encode_jobs: 1,
    ingest_receipts: 1,
  };
}
let timer: ReturnType<typeof setInterval> | undefined;
try {
  await admin.query(`CREATE DATABASE "${run}"`);
  createdDb = true;
  operationSignal.throwIfAborted();
  db = new pg.Pool({ connectionString: databaseUrl.href, ...databaseBounds });
  await db.query(await readFile("packages/core/schema.sql", "utf8"));
  await db.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Disposable capacity run')",
    [tenant],
  );
  await db.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(apiKey).digest("hex"),
    tenant,
  ]);
  const credentialsFile = join(directory, "s3.json");
  await writeFile(
    credentialsFile,
    JSON.stringify({
      identities: [
        {
          name: "capacity",
          credentials: [{ accessKey, secretKey }],
          actions: ["Admin", "Read", "Write", "List", "Tagging"],
        },
      ],
    }),
    { mode: 0o600 },
  );
  createdContainer = true;
  await command([
    "run",
    "-d",
    "--name",
    run,
    "--pull=never",
    "--memory=1g",
    "--cpus=2",
    "-e",
    "GOMEMLIMIT=768MiB",
    "-p",
    "127.0.0.1::8333",
    "-v",
    `${credentialsFile}:/run/s3.json:ro,Z`,
    "--entrypoint",
    "/bin/sh",
    String((evidence.runtime as Record<string, unknown>).seaweedfs_image),
    "-c",
    "mkdir -p /data; exec weed server -dir=/data -s3 -s3.config=/run/s3.json -ip=127.0.0.1 -ip.bind=0.0.0.0 -volume.max=10",
  ]);
  const port = await command(["port", run, "8333/tcp"]);
  evidence.storage_image_id = await command([
    "inspect",
    "--format",
    "{{.Image}}",
    run,
  ]);
  check(/^127\.0\.0\.1:\d+$/.test(port), "Storage must bind only to loopback.");
  const endpoint = "http://" + port;
  s3 = new S3Client({
    endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 1,
  });
  let ready = false;
  for (let n = 0; n < 60; n++) {
    operationSignal.throwIfAborted();
    try {
      await s3.send(new CreateBucketCommand({ Bucket: bucket }), {
        abortSignal: operationSignal,
      });
      ready = true;
      break;
    } catch {
      await pause(1000);
    }
  }
  check(ready, "Isolated storage startup timed out.");
  await startApi(endpoint);
  if (mediaProfile) {
    stage = profile.sustained ? "sustained-media" : "combined-media";
    const media: Record<string, unknown> = {};
    evidence.media = media;
    timer = setInterval(() => void sample(), 500);
    try {
      await measureMediaWorkload({
        directory,
        name: run,
        db,
        s3,
        bucket,
        signal: operationSignal,
        sustained: profile.sustained,
        transfer,
        command,
        report: media,
        environment: {
          DATABASE_URL: databaseUrl.href,
          S3_ENDPOINT: endpoint,
          S3_PUBLIC_ENDPOINT: endpoint,
          S3_BUCKET: bucket,
          S3_ACCESS_KEY: accessKey,
          S3_SECRET_KEY: secretKey,
          SIGNING_SECRET: randomBytes(32).toString("hex"),
          PUBLIC_URL: base,
          WORKER_MEDIA_CONCURRENCY: "2",
          ...(profile.sustained ? { TMPDIR: "/work" } : {}),
          SMTP_HOST: "",
          SMTP_FROM: "",
          SMTP_USER: "",
          SMTP_PASSWORD: "",
        },
        upload: (file, size, hash) => upload(size, hash, undefined, file),
      });
    } finally {
      clearInterval(timer);
      timer = undefined;
      while (sampling) await pause(20);
      latency.sort((a, b) => a - b);
      media.api = {
        process_lifetime_peak_rss_kib: apiPeakRssKiB,
        client_peak_observed_rss_bytes: clientPeakRssBytes,
        readiness_samples: latency.length,
        readiness_failures: healthFailures,
        readiness_p95_ms: Number(
          (
            latency[Math.max(0, Math.ceil(latency.length * 0.95) - 1)] ?? 0
          ).toFixed(2),
        ),
      };
    }
  }
  for (const profile of [
    { concurrency: 1, bytes: 5 * 1024 ** 3, restart: true },
    { concurrency: 2, bytes: 512 * MiB + 123, restart: false },
    { concurrency: 4, bytes: 256 * MiB + 123, restart: false },
  ]) {
    operationSignal.throwIfAborted();
    if (mediaProfile) continue;
    if (selection === "--profile=large" && !profile.restart) continue;
    if (selection === "--profile=concurrent" && profile.restart) continue;
    if (selection === "--profile=four" && profile.concurrency !== 4) continue;
    stage = `upload-${profile.concurrency}x${profile.bytes}`;
    console.log(`Starting ${stage} (real bytes, disposable local storage).`);
    // Reference hashing is outside the measured workload and health sampling.
    const expectedHash = hashBytes(profile.bytes);
    latency.length = 0;
    healthFailures = 0;
    apiPeakRssKiB = 0;
    clientPeakRssBytes = 0;
    await sample();
    timer = setInterval(() => void sample(), 500);
    const start = performance.now();
    const results = await Promise.allSettled(
      Array.from({ length: profile.concurrency }, () =>
        upload(
          profile.bytes,
          expectedHash,
          profile.restart ? endpoint : undefined,
        ),
      ),
    );
    clearInterval(timer);
    timer = undefined;
    while (sampling) await pause(20);
    await sample();
    const failures = results.filter((r) => r.status === "rejected");
    if (failures.length) {
      evidence.failure_details = failures.map((r) =>
        r.reason instanceof MeasurementError
          ? r.reason.message
          : (r.reason?.name ?? "Unknown"),
      );
      await writeFile(
        join(directory, "failure-private.json"),
        JSON.stringify(
          failures.map((r) => ({
            name: r.reason?.name,
            message: r.reason?.message,
            stack: r.reason?.stack,
            cause: {
              name: r.reason?.cause?.name,
              code: r.reason?.cause?.code,
              message: r.reason?.cause?.message,
            },
          })),
        ),
        { mode: 0o600 },
      );
    }
    check(
      !failures.length,
      `Upload profile failed (${failures.length} upload failures).`,
    );
    latency.sort((a, b) => a - b);
    (evidence.profiles as unknown[]).push({
      ...profile,
      total_wall_ms_including_readback: Math.round(performance.now() - start),
      api_process_lifetime_peak_rss_kib: apiPeakRssKiB,
      client_peak_observed_rss_bytes: clientPeakRssBytes,
      readiness_samples: latency.length,
      readiness_failures: healthFailures,
      readiness_p95_ms: Number(
        (
          latency[Math.max(0, Math.ceil(latency.length * 0.95) - 1)] ?? 0
        ).toFixed(2),
      ),
      files: results.map((r) => (r as PromiseFulfilledResult<unknown>).value),
    });
    console.log(
      `Completed ${stage}; SHA256 readback and durable admission verified.`,
    );
  }
  evidence.result = "passed";
} catch (error) {
  evidence.result = interrupted ? "interrupted" : "failed";
  if (error instanceof MeasurementError) evidence.failure = error.message;
  evidence.failed_stage = stage;
  process.exitCode =
    interrupted === "SIGINT" ? 130 : interrupted === "SIGTERM" ? 143 : 1;
  console.error(
    `Capacity measurement failed at ${stage}; no credentials printed.`,
  );
} finally {
  if (timer) clearInterval(timer);
  await stopApi();
  while (sampling) await pause(20);
  s3?.destroy();
  await db?.end();
  const cleanup = {
    container_removed: !createdContainer,
    database_removed: !createdDb,
    credentials_removed: false,
  };
  if (createdContainer) {
    if (evidence.result !== "passed") {
      try {
        await writeFile(
          join(directory, "storage-private.log"),
          await execute("podman", ["logs", run], { timeout: 10000 }).then(
            ({ stdout, stderr }) => stdout + stderr,
          ),
          { mode: 0o600 },
        );
      } catch {
        /* no raw logs in public evidence */
      }
    }
    try {
      const state = await command([
        "inspect",
        "--format",
        "{{.State.Running}} {{.State.OOMKilled}} {{.State.ExitCode}}",
        run,
      ]);
      const [running, oomKilled, exitCode] = state.split(" ");
      evidence.storage_at_cleanup = {
        running: running === "true",
        oom_killed: oomKilled === "true",
        exit_code: Number(exitCode),
      };
      if (
        profile.sustained &&
        evidence.result === "passed" &&
        (running !== "true" || oomKilled !== "false")
      ) {
        evidence.result = "failed";
        evidence.failure =
          "Storage did not remain running without OOM until cleanup.";
        process.exitCode = 1;
      }
    } catch {
      /* cleanup still proceeds */
    }
    try {
      await command(["rm", "-f", run]);
      cleanup.container_removed = true;
    } catch {
      process.exitCode = 1;
    }
  }
  if (createdDb) {
    try {
      await admin.query(`DROP DATABASE "${run}" WITH (FORCE)`);
      cleanup.database_removed = true;
    } catch {
      process.exitCode = 1;
    }
  }
  await admin.end();
  await rm(join(directory, "s3.json"), { force: true });
  cleanup.credentials_removed = true;
  evidence.cleanup = cleanup;
  if (!cleanup.container_removed || !cleanup.database_removed)
    evidence.result = "cleanup_failed";
  const destination = join(directory, "result.json");
  await writeFile(destination, JSON.stringify(evidence, null, 2) + "\n", {
    mode: 0o600,
  });
  console.log(`Sanitized measurement: ${destination}`);
}
