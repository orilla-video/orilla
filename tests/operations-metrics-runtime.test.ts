import { afterAll, beforeAll, expect, it } from "vitest";
import pg from "pg";
import { PgBoss } from "pg-boss";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile, writeFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { config } from "../packages/core/infrastructure/config.js";
import { videoWorkerQueues } from "../packages/core/infrastructure/queue-names.js";
import { collectOperationsMetrics } from "../packages/core/infrastructure/operations-collector.js";
const execute = promisify(execFile);
const database = "metrics_" + randomUUID().replaceAll("-", "");
const role = "metricsread_" + randomUUID().replaceAll("-", "");
const admin = new pg.Pool({ connectionString: config.databaseUrl });
let pool: pg.Pool, observer: pg.Pool, broker: PgBoss, observerUrl: string;
beforeAll(async () => {
  if (new URL(config.databaseUrl).hostname !== "127.0.0.1")
    throw Error("Loopback fixtures only");
  await admin.query(`CREATE DATABASE "${database}"`);
  const password = randomBytes(24).toString("hex");
  await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + database;
  pool = new pg.Pool({ connectionString: url.href });
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  broker = new PgBoss({
    connectionString: url.href,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  broker.on("error", () => {});
  await broker.start();
  for (const name of videoWorkerQueues) await broker.createQueue(name);
  await pool.query(
    (
      await readFile("infra/observability/read-only-role.sql", "utf8")
    ).replaceAll("orilla_operations", `"${role}"`),
  );
  url.username = role;
  url.password = password;
  observerUrl = url.href;
  observer = new pg.Pool({
    connectionString: observerUrl,
    max: 1,
    connectionTimeoutMillis: 1000,
  });
});
afterAll(async () => {
  await observer?.end();
  await broker?.stop();
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await admin.query(`DROP ROLE IF EXISTS "${role}"`);
  await admin.end();
});
it("collects through a SELECT-only role using the existing snapshot semantics", async () => {
  const report = await collectOperationsMetrics(observer);
  expect(report.collection_status).toBe("complete");
  if (report.collection_status !== "complete")
    throw Error("Expected complete report");
  expect(report.queues).toHaveLength(13);
  expect(report.worker_progress).toEqual({ scope: "not_observed" });
  await expect(
    observer.query("CREATE TABLE unexpected_write(id int)"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    observer.query("SELECT data FROM pgboss.job"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    observer.query("SELECT config FROM pgboss.instance"),
  ).rejects.toMatchObject({ code: "42501" });
});
it("overall deadline also bounds queued connection acquisition and releases a late client", async () => {
  const held = await observer.connect();
  try {
    const result = await collectOperationsMetrics(observer, { timeoutMs: 25 });
    expect(result).toEqual({
      version: 1,
      collection_status: "unavailable",
      reason: "OBSERVATION_TIMEOUT",
    });
  } finally {
    held.release();
  }
  await expect.poll(() => observer.totalCount).toBe(0);
  expect((await collectOperationsMetrics(observer)).collection_status).toBe(
    "complete",
  );
});
it("overall deadline destroys a blocked observer client and allows a fresh collection afterwards", async () => {
  const locker = await pool.connect();
  try {
    await locker.query(
      "BEGIN; LOCK TABLE pgboss.version IN ACCESS EXCLUSIVE MODE",
    );
    const result = await collectOperationsMetrics(observer, { timeoutMs: 25 });
    expect(result).toEqual({
      version: 1,
      collection_status: "unavailable",
      reason: "OBSERVATION_TIMEOUT",
    });
    expect(observer.totalCount).toBe(0);
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
  expect((await collectOperationsMetrics(observer)).collection_status).toBe(
    "complete",
  );
});
async function port() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const value = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return value;
}
async function until<T>(
  fn: () => Promise<T>,
  good: (value: T) => boolean,
  timeout = 20000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (good(result)) return result;
    } catch {
      /* Wait for the specific owned service. */
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw Error("Owned metrics runtime did not reach the expected state.");
}
it.skipIf(process.env.ORILLA_METRICS_PROMETHEUS !== "1")(
  "compiled exporter feeds persistent Prometheus samples across restart and fails closed after observation access loss",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "orilla-metrics-"));
    const name = "orilla-metrics-" + randomUUID();
    const exporterPort = await port(),
      promPort = await port();
    const base = `http://127.0.0.1:${promPort}`;
    const token = randomBytes(32).toString("hex");
    let child: ReturnType<typeof spawn> | undefined;
    try {
      await mkdir(join(directory, "data"));
      await writeFile(join(directory, "token"), token, { mode: 0o600 });
      await writeFile(join(directory, "database-url"), observerUrl, {
        mode: 0o600,
      });
      await writeFile(
        join(directory, "rules.yml"),
        await readFile("infra/observability/orilla-rules.yml"),
      );
      const configuration = (
        await readFile("infra/observability/prometheus.yml", "utf8")
      )
        .split("  - job_name: orilla-worker-progress")[0]
        .replace("scrape_interval: 30s", "scrape_interval: 1s")
        .replace("evaluation_interval: 30s", "evaluation_interval: 1s")
        .replace("scrape_timeout: 15s", "scrape_timeout: 1s")
        .replace("operations-metrics:9464", `127.0.0.1:${exporterPort}`)
        .replace("/run/secrets/operations_metrics_token", "/evidence/token")
        .replace("/etc/prometheus/orilla-rules.yml", "/evidence/rules.yml");
      await writeFile(join(directory, "prometheus.yml"), configuration);
      child = spawn(
        process.execPath,
        ["build/server/scripts/serve-operations-metrics.js"],
        {
          env: {
            ...process.env,
            OPERATIONS_METRICS_TOKEN_FILE: join(directory, "token"),
            OPERATIONS_DATABASE_URL_FILE: join(directory, "database-url"),
            OPERATIONS_METRICS_PORT: String(exporterPort),
          },
          stdio: "ignore",
        },
      );
      await until(
        () => fetch(`http://127.0.0.1:${exporterPort}/health`),
        (r) => r.status === 200,
      );
      const image =
        "docker.io/prom/prometheus:v3.15.0@sha256:86b17a25c2db1d16a61b16b3c8f336679eb19e26333d03e808da387206e40faa";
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
        "--cpus",
        "0.5",
        "--memory",
        "256m",
        "--pids-limit",
        "128",
        "-v",
        directory + ":/evidence:rw",
        image,
        "--config.file=/evidence/prometheus.yml",
        "--storage.tsdb.path=/evidence/data",
        `--web.listen-address=127.0.0.1:${promPort}`,
      ]);
      const query = async (expression: string) => {
        const response = await fetch(
          base + "/api/v1/query?query=" + encodeURIComponent(expression),
        );
        return (await response.json()).data.result as Array<{
          metric: Record<string, string>;
          value: [number, string];
        }>;
      };
      const tenant = randomUUID();
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Private inventory fixture')",
        [tenant],
      );
      await pool.query(
        `INSERT INTO video_storage_usage(asset_id,tenant_id,generation,title,status,bytes,object_count,measured_generation,measured_finished_at)
        VALUES($1,$2,1,'Private inventory fixture','complete',10,1,1,now())`,
        [randomUUID(), tenant],
      );
      const samples = await until(
        () => query("orilla_operations_collection_success"),
        (r) => r[0]?.value[1] === "1",
      );
      const timestamp = samples[0].value[0];
      const firstHistory = await query(
        `orilla_operations_collection_success @ ${timestamp}`,
      );
      expect(firstHistory[0].value[1]).toBe("1");
      await execute("podman", ["stop", "--time", "20", name]);
      await execute("podman", ["start", name]);
      const history = await until(
        () => query(`orilla_operations_collection_success @ ${timestamp}`),
        (r) => r[0]?.value[1] === "1",
      );
      expect(history[0].value[1]).toBe("1");
      await until(
        () => query('orilla_storage_inventory_bytes{coverage="known"}'),
        (r) => r[0]?.value[1] === "10",
      );
      await pool.query(
        `REVOKE SELECT(status) ON video_storage_usage FROM "${role}"`,
      );
      await until(
        () => query("orilla_storage_inventory_collection_success"),
        (r) => r[0]?.value[1] === "0",
        30000,
      );
      expect(
        (await query("orilla_operations_collection_success"))[0].value[1],
      ).toBe("1");
      expect(
        (await query("orilla_operations_queue_jobs")).length,
      ).toBeGreaterThan(0);
      expect(await query("orilla_storage_inventory_bytes")).toEqual([]);
      expect(
        (await query("orilla_storage_inventory_collection_error"))[0].metric
          .reason,
      ).toBe("ACCESS_DENIED");
      await pool.query(`REVOKE USAGE ON SCHEMA pgboss FROM "${role}"`);
      await until(
        () => query("orilla_operations_collection_success"),
        (r) => r[0]?.value[1] === "0",
        30000,
      );
      expect(await query("orilla_operations_queue_jobs")).toEqual([]);
      const errors = await query("orilla_operations_collection_error");
      expect(errors[0].metric.reason).toBe("ACCESS_DENIED");
    } catch (error) {
      const logs = await execute("podman", ["logs", name]).catch(() => ({
        stdout: "",
        stderr: "No container logs",
      }));
      const target = await fetch(base + "/api/v1/targets")
        .then((r) => r.text())
        .catch(() => "No target response");
      const direct = await fetch(`http://127.0.0.1:${exporterPort}/metrics`, {
        headers: { authorization: `Bearer ${token}` },
      })
        .then((r) => r.text())
        .catch(() => "No exporter response");
      await mkdir(".local/operations-metrics", {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        ".local/operations-metrics/runtime-failure.log",
        (logs.stdout + logs.stderr + target + direct)
          .replaceAll(token, "[REDACTED]")
          .replaceAll(observerUrl, "[REDACTED]"),
        { mode: 0o600 },
      );
      throw error;
    } finally {
      if (child && child.exitCode === null) {
        const stopped = new Promise((resolve) => child!.once("exit", resolve));
        child.kill("SIGTERM");
        await stopped;
      }
      await execute("podman", ["rm", "-f", name]).catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  },
  90000,
);
