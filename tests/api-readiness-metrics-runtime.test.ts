import { expect, it } from "vitest";
import { createServer as httpServer } from "node:http";
import { createServer as tcpServer, type AddressInfo } from "node:net";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const execute = promisify(execFile);
const image =
  "docker.io/prom/prometheus:v3.15.0@sha256:86b17a25c2db1d16a61b16b3c8f336679eb19e26333d03e808da387206e40faa";
async function freePort() {
  const server = tcpServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}
async function until<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  timeout = 25000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  do {
    try {
      const value = await read();
      if (accept(value)) return value;
    } catch {
      /* owned services may be starting */
    }
    await new Promise((done) => setTimeout(done, 200));
  } while (Date.now() < deadline);
  throw Error("Owned readiness observation did not reach the expected state.");
}
it.skipIf(process.env.ORILLA_METRICS_PROMETHEUS !== "1")(
  "compiled exporter and pinned Prometheus retain API readiness 1/0/1 despite failed database collection",
  async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "orilla-readiness-metrics-"),
    );
    const name = "orilla-readiness-" + randomUUID();
    const token = randomBytes(32).toString("hex");
    const exporterPort = await freePort(),
      promPort = await freePort();
    let child: ChildProcess | undefined,
      healthy = true,
      observations = 0;
    const api = httpServer((req, res) => {
      observations++;
      if (req.url !== "/health/ready" || req.method !== "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(healthy ? 200 : 503, {
        "Content-Type": "application/json",
      });
      res.end(JSON.stringify({ status: healthy ? "ok" : "unavailable" }));
    });
    // Synthetic protocol rejection: never connect to the real database or S3.
    const rejectedDatabase = tcpServer((socket) => socket.destroy());
    try {
      await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
      await new Promise<void>((done) =>
        rejectedDatabase.listen(0, "127.0.0.1", done),
      );
      const apiPort = (api.address() as AddressInfo).port;
      const pgPort = (rejectedDatabase.address() as AddressInfo).port;
      await writeFile(join(directory, "token"), token, { mode: 0o600 });
      await writeFile(
        join(directory, "database-url"),
        `postgresql://fixture:fixture@127.0.0.1:${pgPort}/fixture`,
        { mode: 0o600 },
      );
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
        .replace("/run/secrets/operations_metrics_token", "/fixture/token")
        .replace("/etc/prometheus/orilla-rules.yml", "/fixture/rules.yml");
      await writeFile(join(directory, "prometheus.yml"), configuration);
      child = spawn(
        process.execPath,
        [resolve("build/server/scripts/serve-operations-metrics.js")],
        {
          cwd: directory,
          env: {
            PATH: process.env.PATH,
            OPERATIONS_METRICS_TOKEN_FILE: join(directory, "token"),
            OPERATIONS_DATABASE_URL_FILE: join(directory, "database-url"),
            OPERATIONS_METRICS_PORT: String(exporterPort),
            OPERATIONS_API_READINESS_URL: `http://127.0.0.1:${apiPort}/health/ready`,
          },
          stdio: "ignore",
        },
      );
      const exporter = `http://127.0.0.1:${exporterPort}`;
      await until(
        () =>
          fetch(exporter + "/health", { signal: AbortSignal.timeout(1000) }),
        (r) => r.status === 200,
        5000,
      );
      expect((await fetch(exporter + "/metrics")).status).toBe(401);
      expect(observations).toBe(0);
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
        directory + ":/fixture:rw",
        image,
        "--config.file=/fixture/prometheus.yml",
        "--storage.tsdb.path=/fixture/data",
        `--web.listen-address=127.0.0.1:${promPort}`,
      ]);
      const query = async (expression: string) => {
        const response = await fetch(
          `http://127.0.0.1:${promPort}/api/v1/query?query=${encodeURIComponent(expression)}`,
          { signal: AbortSignal.timeout(1000) },
        );
        const body = await response.json();
        if (body.status !== "success")
          throw Error("Owned metrics query failed.");
        return body.data.result as Array<{
          metric: Record<string, string>;
          value: [number, string];
        }>;
      };
      const metric = "orilla_api_readiness_success";
      const first = await until(
        () => query(metric),
        (result) => result[0]?.value[1] === "1",
      );
      expect(Object.keys(first[0].metric).sort()).toEqual([
        "__name__",
        "instance",
        "job",
      ]);
      expect(
        (await query("orilla_operations_collection_success"))[0].value[1],
      ).toBe("0");
      const timestamp = Number(
        (await query("orilla_api_readiness_observed_timestamp_seconds"))[0]
          .value[1],
      );
      expect(Date.now() / 1000 - timestamp).toBeGreaterThanOrEqual(0);
      expect(Date.now() / 1000 - timestamp).toBeLessThan(5);
      healthy = false;
      await until(
        () => query(metric),
        (result) => result[0]?.value[1] === "0",
      );
      healthy = true;
      await until(
        () => query(metric),
        (result) => result[0]?.value[1] === "1",
      );
      expect((await query(`min_over_time(${metric}[1m])`))[0].value[1]).toBe(
        "0",
      );
      expect((await query(`max_over_time(${metric}[1m])`))[0].value[1]).toBe(
        "1",
      );
    } finally {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const stopped = new Promise<void>((done) =>
          child!.once("exit", () => done()),
        );
        child.kill("SIGTERM");
        const timer = setTimeout(() => child!.kill("SIGKILL"), 3000);
        timer.unref();
        await stopped;
        clearTimeout(timer);
      }
      await execute("podman", ["rm", "-f", name]).catch(() => {});
      api.closeAllConnections();
      await new Promise<void>((done) => api.close(() => done()));
      await new Promise<void>((done) => rejectedDatabase.close(() => done()));
      await rm(directory, { recursive: true, force: true });
    }
  },
  75000,
);
