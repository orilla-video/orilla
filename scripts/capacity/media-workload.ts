import {
  stopCapacityWorker,
  type ContainerCommand,
} from "./worker-shutdown.js";
/** Real, local media workload for the existing disposable capacity runner. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile, rm, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
  GetObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import type pg from "pg";
import { runMediaCohorts } from "./media-cohorts.js";

const execute = promisify(execFile);
export type MediaUpload = { asset_id?: string; [key: string]: unknown };
export type TransferActivity = { active: number };
export async function measureMediaWorkload(options: {
  directory: string;
  name: string;
  db: pg.Pool;
  s3: S3Client;
  bucket: string;
  signal: AbortSignal;
  sustained?: boolean;
  environment: Record<string, string>;
  transfer: TransferActivity;
  upload: (file: string, bytes: number, hash: string) => Promise<MediaUpload>;
  report: Record<string, unknown>;
  command: ContainerCommand;
}) {
  const { directory, name, db, s3, bucket, signal, report, command } = options;
  const image = process.env.ORILLA_CAPACITY_WORKER_IMAGE;
  if (!image || !/^localhost\/orilla-app:[\w.-]+$/.test(image))
    throw new Error(
      "Set ORILLA_CAPACITY_WORKER_IMAGE to an existing local Orilla application image.",
    );
  const check = (value: unknown, message: string): void => {
    if (!value) throw new Error(message);
  };
  const pause = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const envFile = join(directory, "worker.env");
  const source = join(directory, "source.mp4");
  const worker = name + "-worker";
  let created = false,
    timer: ReturnType<typeof setInterval> | undefined;
  let sampling = false,
    activePeak = 0,
    ffmpegPeak = 0,
    overlapSamples = 0;
  let workerMemoryPeak = 0,
    workerCpuPeak = 0,
    resourceSamples = 0,
    sampleCount = 0;
  let storageMemoryPeak = 0;
  report.runner_sha256 = createHash("sha256")
    .update(await readFile(new URL(import.meta.url)))
    .digest("hex");
  const start = performance.now();
  report.workload = {
    videos: options.sustained ? 0 : 4,
    videos_per_cohort: 4,
    sustained: options.sustained ?? false,
    ...(options.sustained
      ? {
          minimum_duration_ms: 1_800_000,
          maximum_cohorts: 12,
          maximum_workload_ms: 3_600_000,
          worker_scratch_path: "/work",
          worker_scratch_storage: "container writable layer; no physical quota",
        }
      : {}),
    source_duration_seconds: 30,
    source_resolution: "1920x1080",
    source_video_codec: "h264",
    source_audio_codec: "aac",
    media_concurrency: 2,
    worker_cpu_limit: 2,
    worker_memory_bytes: 2 * 1024 ** 3,
    storage_cpu_limit: 2,
    storage_memory_bytes: 1024 ** 3,
  };
  report.worker_image = image;
  async function resources(container: string) {
    const usage = JSON.parse(
      await command(["stats", "--no-stream", "--format", "json", container]),
    )[0];
    const memory = String(usage.mem_usage).match(/^([\d.]+)(kB|MB|GB|B)/);
    check(memory, "Unrecognized container resource measurement.");
    const scale: Record<string, number> = {
      B: 1,
      kB: 1000,
      MB: 1000 ** 2,
      GB: 1000 ** 3,
    };
    return {
      memory_bytes_approx: Number(memory![1]) * scale[memory![2]],
      cpu_percent: parseFloat(usage.cpu_percent),
    };
  }
  async function scratch() {
    return JSON.parse(
      await command([
        "exec",
        worker,
        "node",
        "--input-type=module",
        "--eval",
        "import{readdir,statfs}from'node:fs/promises';const s=await statfs('/work');console.log(JSON.stringify({entries:(await readdir('/work')).length,available_bytes:s.bavail*s.bsize,free_inodes:s.ffree}))",
      ]),
    ) as { entries: number; available_bytes: number; free_inodes: number };
  }
  async function counts() {
    const active = Number(
      (
        await db.query(
          "SELECT count(*)::int n FROM assets WHERE status='processing' AND processing_token IS NOT NULL",
        )
      ).rows[0].n,
    );
    const top = await command(["top", worker, "comm"]);
    const encoders = top
      .split("\n")
      .filter((line) => line.trim() === "ffmpeg").length;
    return { active, encoders };
  }
  async function sample() {
    if (sampling) return;
    sampling = true;
    try {
      const { active, encoders } = await counts();
      activePeak = Math.max(activePeak, active);
      ffmpegPeak = Math.max(ffmpegPeak, encoders);
      if (options.transfer.active > 0 && encoders > 0) overlapSamples++;
      check(
        active <= 2,
        "Media workload exceeded two primary encoding claims.",
      );
      if (sampleCount % 10 === 0) {
        const usage = await resources(worker);
        workerMemoryPeak = Math.max(
          workerMemoryPeak,
          usage.memory_bytes_approx,
        );
        workerCpuPeak = Math.max(workerCpuPeak, usage.cpu_percent);
        if (options.sustained)
          storageMemoryPeak = Math.max(
            storageMemoryPeak,
            (await resources(name)).memory_bytes_approx,
          );
        resourceSamples++;
      }
      sampleCount++;
    } finally {
      sampling = false;
    }
  }
  // Retain sampled failures instead of turning a broken observer into success.
  let sampleFailure: unknown;
  let heartbeatAt = performance.now();
  async function observe() {
    try {
      await sample();
      if (options.sustained && performance.now() - heartbeatAt >= 60000) {
        heartbeatAt = performance.now();
        console.log(
          `Sustained observation: ${Math.round((heartbeatAt - start) / 1000)}s including preparation; ${(report.cohorts as unknown[]).length} cohorts verified; worker memory peak approximately ${Math.round(workerMemoryPeak / 1e6)} MB; at most ${activePeak} primary claims and ${ffmpegPeak} FFmpeg processes.`,
        );
      }
    } catch (error) {
      sampleFailure = error;
    }
  }
  async function waitFor(checkpoint: () => Promise<boolean>, timeout: number) {
    const until = performance.now() + timeout;
    do {
      signal.throwIfAborted();
      if (sampleFailure) throw sampleFailure;
      if (await checkpoint()) return;
      await pause(200);
    } while (performance.now() < until);
    throw new Error("Combined media workload checkpoint timed out.");
  }
  try {
    console.log(
      "Preparing one real 1080p H.264/AAC source for the selected media workload.",
    );
    await execute(
      "ffmpeg",
      [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1920x1080:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000",
        "-t",
        "30",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "10",
        "-threads",
        "2",
        "-c:a",
        "aac",
        "-movflags",
        "+faststart",
        source,
      ],
      { timeout: 120000, signal },
    );
    const bytes = (await stat(source)).size;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(source)) hash.update(chunk);
    const digest = hash.digest("hex");
    report.source = { bytes, sha256: digest };
    await execute("pnpm", ["build:server"], { timeout: 120000, signal });
    await writeFile(
      envFile,
      Object.entries(options.environment)
        .map(([key, value]) => {
          check(!/[\r\n]/.test(value), "Invalid private worker environment.");
          return `${key}=${value}`;
        })
        .join("\n") + "\n",
      { mode: 0o600 },
    );
    created = true;
    await command([
      "run",
      "-d",
      "--name",
      worker,
      "--pull=never",
      "--network=host",
      "--security-opt=label=disable",
      "--memory=2g",
      "--cpus=2",
      "--pids-limit=256",
      "--env-file",
      envFile,
      "-v",
      `${resolve("build/server")}:/app/current:ro`,
      "--workdir",
      "/app/current",
      "--entrypoint",
      "node",
      image,
      "apps/worker/src/index.js",
    ]);
    report.worker_image_id = await command([
      "inspect",
      "--format",
      "{{.Image}}",
      worker,
    ]);
    // A worker uses its actual broker and handlers; no direct handler invocation.
    await waitFor(
      async () =>
        (await db.query("SELECT to_regclass('pgboss.job') name")).rows[0]
          .name !== null,
      30000,
    );
    if (options.sustained) {
      report.initial_scratch = await scratch();
      check(
        (report.initial_scratch as { entries: number }).entries === 0,
        "Owned worker scratch was not initially empty.",
      );
      report.initial_resources = {
        worker: await resources(worker),
        storage: await resources(name),
      };
    }
    report.uploads = [];
    report.outputs = [];
    report.cohorts = [];
    const workloadStarted = performance.now();
    report.schedule = await runMediaCohorts({
      sustained: options.sustained ?? false,
      signal,
      cohort: async (cohortIndex) => {
        const overlapBefore = overlapSamples;
        const uploadsStarted = performance.now();
        console.log(
          "Uploading the first two videos and waiting for two actual FFmpeg processes.",
        );
        const first = await Promise.allSettled([
          options.upload(source, bytes, digest),
          options.upload(source, bytes, digest),
        ]);
        check(
          first.every((value) => value.status === "fulfilled"),
          "Initial real media upload failed.",
        );
        await waitFor(async () => (await counts()).encoders >= 2, 60000);
        await sample();
        timer ??= setInterval(() => void observe(), 100);
        console.log(
          "Two encoders active; starting two additional multipart uploads.",
        );
        const second = await Promise.allSettled([
          options.upload(source, bytes, digest),
          options.upload(source, bytes, digest),
        ]);
        check(
          second.every((value) => value.status === "fulfilled"),
          "Concurrent real media upload failed.",
        );
        const files = [...first, ...second].map(
          (value) => (value as PromiseFulfilledResult<MediaUpload>).value,
        );
        const ids = files.map((file) => file.asset_id);
        check(
          ids.every((id) => typeof id === "string") && new Set(ids).size === 4,
          "Expected four distinct media assets for this cohort.",
        );
        (report.uploads as MediaUpload[]).push(...files);
        (report.workload as Record<string, unknown>).videos = (
          report.uploads as unknown[]
        ).length;
        let lastReady = -1;
        await waitFor(async () => {
          const states = (
            await db.query(
              "SELECT status FROM assets WHERE id=ANY($1::uuid[])",
              [ids],
            )
          ).rows;
          check(
            !states.some((row) => row.status === "errored"),
            "A media asset failed encoding.",
          );
          const ready = states.filter((row) => row.status === "ready").length;
          if (ready !== lastReady) {
            console.log(
              `Media cohort ${cohortIndex}: ${ready}/4 assets ready.`,
            );
            lastReady = ready;
          }
          return states.length === 4 && ready === 4;
        }, 600000);
        const uploadToReady = Math.round(performance.now() - uploadsStarted);
        report.upload_to_all_ready_ms = Math.round(
          performance.now() - workloadStarted,
        );
        check(
          overlapSamples > overlapBefore,
          "No actual multipart/FFmpeg overlap was observed.",
        );
        const assets = (
          await db.query(
            "SELECT id,output_prefix,output_files,variants,duration,media_tracks FROM assets WHERE id=ANY($1::uuid[]) ORDER BY created_at",
            [ids],
          )
        ).rows;
        const verified = [];
        for (const [index, asset] of assets.entries()) {
          check(
            asset.variants.length === 4 &&
              Math.abs(Number(asset.duration) - 30) < 1,
            "Expected four renditions and a 30-second presentation.",
          );
          check(
            asset.media_tracks.some(
              (track: { type: string }) => track.type === "audio",
            ),
            "Encoded asset lacks an audio track.",
          );
          for (const file of asset.output_files) {
            const head = await s3.send(
              new HeadObjectCommand({
                Bucket: bucket,
                Key: `${asset.output_prefix}/${file}`,
              }),
              { abortSignal: signal },
            );
            check(
              Number(head.ContentLength) > 0,
              "Published output object is empty or missing.",
            );
          }
          const get = async (file: string) =>
            (
              await s3.send(
                new GetObjectCommand({
                  Bucket: bucket,
                  Key: `${asset.output_prefix}/${file}`,
                }),
                { abortSignal: signal },
              )
            ).Body!.transformToByteArray();
          const master = Buffer.from(await get("master.m3u8")).toString();
          check(
            (master.match(/#EXT-X-STREAM-INF:/g) ?? []).length === 4,
            "Master playlist lacks expected variants.",
          );
          const highest = [...asset.variants].sort(
            (a: { height: number }, b: { height: number }) =>
              b.height - a.height,
          )[0];
          const playlist = Buffer.from(
            await get(`${highest.name}/index.m3u8`),
          ).toString();
          check(
            playlist.includes("#EXT-X-ENDLIST"),
            "Published media playlist is not complete VOD.",
          );
          const segment = playlist
            .split(/\r?\n/)
            .find((line) => line.trim() && !line.startsWith("#"))!;
          check(
            segment &&
              /^segment-\d+\.m4s$/.test(segment) &&
              playlist.includes('#EXT-X-MAP:URI="init.mp4"'),
            "Unexpected local HLS segment name.",
          );
          const path = join(directory, `decoded-${index}.mp4`);
          const fragment = Buffer.concat([
            await get(`${highest.name}/init.mp4`),
            await get(`${highest.name}/${segment}`),
          ]);
          await writeFile(path, fragment, {
            mode: 0o600,
          });
          await execute(
            "ffmpeg",
            [
              "-v",
              "error",
              "-xerror",
              "-i",
              path,
              "-map",
              "0:v:0",
              "-map",
              "0:a:0",
              "-t",
              "1",
              "-f",
              "null",
              "-",
            ],
            { timeout: 30000, signal },
          );
          await rm(path);
          verified.push({
            rendition_count: asset.variants.length,
            duration_seconds: Number(asset.duration),
            nonempty_output_objects: asset.output_files.length,
            decoded_highest_video_and_audio: true,
          });
        }
        (report.outputs as unknown[]).push(...verified);
        let rest;
        if (options.sustained) {
          await waitFor(async () => {
            const current = await counts();
            return (
              current.active === 0 &&
              current.encoders === 0 &&
              (await scratch()).entries === 0
            );
          }, 30000);
          rest = {
            scratch: await scratch(),
            worker: await resources(worker),
            storage: await resources(name),
          };
        }
        (report.cohorts as unknown[]).push({
          index: cohortIndex,
          videos: files.length,
          upload_to_all_ready_ms: uploadToReady,
          duration_ms_including_verification: Math.round(
            performance.now() - uploadsStarted,
          ),
          samples_with_multipart_and_ffmpeg: overlapSamples - overlapBefore,
          ...(rest ? { quiescent: rest } : {}),
        });
        await writeFile(
          join(directory, "media-progress.json"),
          JSON.stringify(
            {
              ...report,
              result: "running",
              completed_cohorts: (report.cohorts as unknown[]).length,
            },
            null,
            2,
          ) + "\n",
          { mode: 0o600 },
        );
        console.log(
          `Media cohort ${cohortIndex} verified; ${Math.round((performance.now() - workloadStarted) / 1000)} seconds on the same worker.`,
        );
      },
    });
    (report.workload as Record<string, unknown>).videos = (
      report.uploads as unknown[]
    ).length;
    if (timer) clearInterval(timer);
    timer = undefined;
    while (sampling) await pause(20);
    if (sampleFailure) throw sampleFailure;
    report.result = "passed";
  } catch (error) {
    report.result = "failed";
    await writeFile(
      join(directory, "media-failure-private.json"),
      JSON.stringify({
        name: (error as Error)?.name,
        message: (error as Error)?.message,
        stack: (error as Error)?.stack,
      }),
      { mode: 0o600 },
    );
    throw error;
  } finally {
    if (timer) clearInterval(timer);
    while (sampling) await pause(20);
    report.observation = {
      samples: sampleCount,
      max_primary_claims: activePeak,
      max_simultaneous_ffmpeg: ffmpegPeak,
      samples_with_multipart_and_ffmpeg: overlapSamples,
      sampled_peak_worker_memory_bytes_approx: workerMemoryPeak,
      sampled_peak_worker_cpu_percent: workerCpuPeak,
      ...(options.sustained
        ? { sampled_peak_storage_memory_bytes_approx: storageMemoryPeak }
        : {}),
      resource_samples: resourceSamples,
      total_ms_including_preparation_and_verification: Math.round(
        performance.now() - start,
      ),
    };
    let workerRemoved = !created;
    let gracefulStop = !created;
    try {
      if (created) {
        try {
          const stopped = await stopCapacityWorker(command, worker);
          report.worker_at_cleanup = stopped;
          gracefulStop = stopped.graceful;
        } catch {
          report.worker_at_cleanup = {
            graceful: false,
            error: "Worker shutdown could not be confirmed.",
          };
          /* Independent force removal and private-file cleanup still proceed. */
        }
        try {
          const raw = await execute("podman", ["logs", worker], {
            timeout: 10000,
          });
          await writeFile(
            join(directory, "worker-private.log"),
            raw.stdout + raw.stderr,
            { mode: 0o600 },
          );
        } catch {
          /* cleanup continues */
        }
        await command(["rm", "-f", "--ignore", worker]);
        workerRemoved = true;
      }
    } finally {
      const files = await Promise.allSettled([
        rm(envFile, { force: true }),
        rm(source, { force: true }),
      ]);
      const cleanup = {
        worker_removed: workerRemoved,
        credentials_removed: files[0].status === "fulfilled",
        source_removed: files[1].status === "fulfilled",
      };
      report.cleanup = cleanup;
      if (!Object.values(cleanup).every(Boolean)) {
        report.result = "cleanup_failed";
        throw new Error(
          "Combined media workload cleanup failed; private files were independently cleaned where possible.",
        );
      }
      if (!gracefulStop) {
        report.result = "shutdown_failed";
        throw new Error(
          "Combined workload worker did not shut down gracefully; owned resources were removed.",
        );
      }
    }
  }
}
