import { expect, it } from "vitest";
import pg from "pg";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile, writeFile, mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createServer as createPortProbe } from "node:net";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { config } from "../packages/core/infrastructure/config.js";
const execute = promisify(execFile);
async function port() {
  const server = createPortProbe();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const result = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return result;
}
async function until<T>(
  observe: () => Promise<T>,
  ready: (value: T) => boolean,
) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const result = await observe();
      if (ready(result)) return result;
    } catch {
      /* Specific owned processes are starting. */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw Error("Owned worker metrics runtime did not reach expected state.");
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", resolve),
  );
  child.kill("SIGTERM");
  expect(await exited).toBe(0);
}
it.skipIf(process.env.ORILLA_METRICS_PROMETHEUS !== "1")(
  "real compiled video/webhook workers expose authenticated local progress to Prometheus and withdraw their endpoint on shutdown",
  async () => {
    if (new URL(config.databaseUrl).hostname !== "127.0.0.1")
      throw Error("Loopback fixtures only");
    const admin = new pg.Pool({ connectionString: config.databaseUrl });
    const database = "workermetrics_" + randomUUID().replaceAll("-", "");
    const name = "orilla-worker-metrics-" + randomUUID();
    const directory = await mkdtemp(
      join(tmpdir(), "orilla-worker-metrics-runtime-"),
    );
    const token = randomBytes(32).toString("hex");
    const children: ChildProcess[] = [];
    let pool: pg.Pool | undefined,
      storageRequests = 0;
    const storage = createServer((_req, res) => {
      storageRequests++;
      res.writeHead(500);
      res.end();
    });
    try {
      await admin.query(`CREATE DATABASE "${database}"`);
      const url = new URL(config.databaseUrl);
      url.pathname = "/" + database;
      pool = new pg.Pool({ connectionString: url.href });
      await pool.query(await readFile("packages/core/schema.sql", "utf8"));
      await new Promise<void>((resolve) =>
        storage.listen(0, "127.0.0.1", resolve),
      );
      const endpoint =
        "http://127.0.0.1:" + (storage.address() as { port: number }).port;
      const videoPort = await port(),
        webhooksPort = await port(),
        promPort = await port();
      await writeFile(join(directory, "token"), token, { mode: 0o600 });
      for (const [service, workerPort, entry] of [
        ["video", videoPort, "index"],
        ["webhooks", webhooksPort, "webhooks"],
      ] as const) {
        const child = spawn(
          process.execPath,
          [`build/server/apps/worker/src/${entry}.js`],
          {
            env: {
              ...process.env,
              DATABASE_URL: url.href,
              SIGNING_SECRET: randomBytes(32).toString("hex"),
              S3_ENDPOINT: endpoint,
              S3_PUBLIC_ENDPOINT: endpoint,
              S3_ACCESS_KEY: "fixture",
              S3_SECRET_KEY: "fixture",
              WORKER_METRICS_TOKEN_FILE: join(directory, "token"),
              WORKER_METRICS_HOST: "127.0.0.1",
              WORKER_METRICS_PORT: String(workerPort),
              WORKER_HEALTH_DIRECTORY: join(directory, service),
            },
            stdio: ["ignore", "ignore", "ignore"],
          },
        );
        children.push(child);
        await until(
          async () => {
            if (child.exitCode !== null) throw Error("Worker exited");
            const response = await fetch(
              `http://127.0.0.1:${workerPort}/metrics`,
              { headers: { authorization: `Bearer ${token}` } },
            );
            return response.text();
          },
          (body) =>
            body.includes(
              `orilla_worker_progress_ready{service="${service}"} 1\n`,
            ),
        );
        expect(
          (await fetch(`http://127.0.0.1:${workerPort}/metrics`)).status,
        ).toBe(401);
      }
      const original = await readFile(
        "infra/observability/prometheus.yml",
        "utf8",
      );
      // Keep the fixture on loopback even when more scrape jobs follow it.
      const workerJob = original
        .split(/(?=^  - job_name: )/m)
        .find((job) =>
          job.startsWith("  - job_name: orilla-worker-progress\n"),
        );
      if (!workerJob) throw Error("Missing worker scrape configuration.");
      const configuration = (
        original.split("scrape_configs:")[0] +
        "scrape_configs:\n" +
        workerJob
      )
        .replace("scrape_interval: 30s", "scrape_interval: 1s")
        .replace("scrape_timeout: 5s", "scrape_timeout: 1s")
        .replace("/etc/prometheus/orilla-rules.yml", "/evidence/rules.yml")
        .replace("/run/secrets/operations_metrics_token", "/evidence/token")
        .replace("worker:9465", `127.0.0.1:${videoPort}`)
        .replace("webhooks:9465", `127.0.0.1:${webhooksPort}`);
      await writeFile(join(directory, "prometheus.yml"), configuration);
      await writeFile(
        join(directory, "rules.yml"),
        await readFile("infra/observability/orilla-rules.yml"),
      );
      await mkdir(join(directory, "data"));
      await execute("podman", [
        "run",
        "-d",
        "--name",
        name,
        "--network",
        "host",
        "--userns=keep-id",
        "--user",
        `${process.getuid!()}:65534`,
        "--security-opt",
        "label=disable",
        "--memory",
        "256m",
        "--cpus",
        "0.5",
        "-v",
        directory + ":/evidence:rw",
        "docker.io/prom/prometheus:v3.15.0@sha256:86b17a25c2db1d16a61b16b3c8f336679eb19e26333d03e808da387206e40faa",
        "--config.file=/evidence/prometheus.yml",
        "--storage.tsdb.path=/evidence/data",
        `--web.listen-address=127.0.0.1:${promPort}`,
      ]);
      const query = async (expression: string) => {
        const response = await fetch(
          `http://127.0.0.1:${promPort}/api/v1/query?query=` +
            encodeURIComponent(expression),
        );
        return (await response.json()).data.result as Array<{
          metric: Record<string, string>;
          value: [number, string];
        }>;
      };
      const workers = await until(
        () => query("orilla_worker_progress_ready"),
        (rows) =>
          rows.length === 2 && rows.every((row) => row.value[1] === "1"),
      );
      expect(workers.map((row) => row.metric.service).sort()).toEqual([
        "video",
        "webhooks",
      ]);
      const temporary = await until(
        () => query("orilla_worker_temporary_storage_collection_success"),
        (rows) =>
          rows.length === 2 && rows.every((row) => row.value[1] === "1"),
      );
      expect(temporary.map((row) => row.metric.service).sort()).toEqual([
        "video",
        "webhooks",
      ]);
      const capacities = await query(
        'orilla_worker_temporary_storage_bytes{kind="capacity"}',
      );
      expect(capacities).toHaveLength(2);
      expect(capacities.every((row) => Number(row.value[1]) > 0)).toBe(true);
      const available = await query(
        'orilla_worker_temporary_storage_bytes{kind="available"}',
      );
      expect(available).toHaveLength(2);
      expect(available.every((row) => Number(row.value[1]) >= 0)).toBe(true);
      await stop(children[0]);
      await until(
        () => query('up{job="orilla-worker-progress"}'),
        (rows) =>
          rows.some(
            (row) =>
              row.metric.instance === `127.0.0.1:${videoPort}` &&
              row.value[1] === "0",
          ),
      );
      const remaining = await query("orilla_worker_progress_ready");
      expect(remaining.map((row) => row.metric.service)).toEqual(["webhooks"]);
      expect(storageRequests).toBe(0);
    } finally {
      for (const child of children) await stop(child);
      await execute("podman", ["rm", "-f", name]).catch(() => {});
      if (storage.listening)
        await new Promise<void>((resolve) => storage.close(() => resolve()));
      await pool?.end();
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
  90000,
);
