import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import {
  S3Client,
  CreateBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
const execute = promisify(execFile);
async function until<T>(
  observe: () => Promise<T>,
  ready: (value: T) => boolean,
) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const value = await observe();
      if (ready(value)) return value;
    } catch {
      /* Owned containers are starting. */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw Error("Owned native storage metrics did not reach expected state.");
}
async function port() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const p = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return p;
}
it.skipIf(process.env.ORILLA_METRICS_PROMETHEUS !== "1")(
  "native storage observations reach Prometheus without path/bucket/object labels, and become absent when the target stops",
  async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "orilla-native-storage-metrics-"),
    );
    const name = "orilla-native-storage-" + randomUUID(),
      promName = name + "-prom";
    const env = {
      ...process.env,
      S3_ACCESS_KEY: "fixture_access_0123456789",
      S3_SECRET_KEY: "fixture_secret_01234567890123456789",
      STORAGE_METRICS_ENABLED: "1",
    };
    let client: S3Client | undefined;
    try {
      await mkdir(join(directory, "objects"));
      await mkdir(join(directory, "prom-data"));
      await execute(
        "podman",
        [
          "run",
          "-d",
          "--name",
          name,
          "--entrypoint",
          "/bin/sh",
          "--userns=keep-id",
          "--user",
          "1000:1000",
          "--read-only",
          "--tmpfs",
          "/tmp:rw,noexec,nosuid,size=64m,mode=1777",
          "--memory",
          "1g",
          "--cpus",
          "1",
          "--pids-limit",
          "256",
          "--security-opt",
          "label=disable",
          "-v",
          resolve("infra/seaweed-production-entrypoint.sh") +
            ":/orilla-entrypoint.sh:ro",
          "-v",
          join(directory, "objects") + ":/data:rw",
          "--env",
          "S3_ACCESS_KEY",
          "--env",
          "S3_SECRET_KEY",
          "--env",
          "STORAGE_METRICS_ENABLED",
          "--env",
          "GOMEMLIMIT=768MiB",
          "-p",
          "127.0.0.1::9324",
          "-p",
          "127.0.0.1::8333",
          process.env.ORILLA_STORAGE_METRICS_IMAGE ??
            "docker.io/chrislusf/seaweedfs:4.48@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d",
          "/orilla-entrypoint.sh",
          "server",
          "-dir=/data",
          "-s3",
          "-s3.port=8333",
          "-s3.config=/tmp/video-s3.json",
          "-ip=127.0.0.1",
          "-ip.bind=0.0.0.0",
          "-volume.max=10",
          "-master.volumeSizeLimitMB=16",
          "-master.telemetry=false",
        ],
        { env },
      );
      const published = async (p: string) =>
        (await execute("podman", ["port", name, p])).stdout
          .trim()
          .split(":")
          .at(-1)!;
      const metricsPort = await published("9324"),
        s3Port = await published("8333");
      const native = await until(
        async () => {
          const r = await fetch(`http://127.0.0.1:${metricsPort}/metrics`);
          return r.text();
        },
        (body) => body.includes("SeaweedFS_volumeServer_resource"),
      );
      // Raw native labels exist; the storage job must filter them before TSDB storage.
      expect(native.includes('name="/data"')).toBe(true);
      const original = await readFile(
        "infra/observability/prometheus.yml",
        "utf8",
      );
      const storageJob = original.slice(
        original.indexOf("  - job_name: orilla-storage"),
      );
      const config = (
        original.split("scrape_configs:")[0] +
        "scrape_configs:\n" +
        storageJob
      )
        .replace("scrape_interval: 30s", "scrape_interval: 1s")
        .replace("scrape_timeout: 5s", "scrape_timeout: 1s")
        .replace("/etc/prometheus/orilla-rules.yml", "/evidence/rules.yml")
        .replace("seaweedfs:9324", `127.0.0.1:${metricsPort}`);
      await writeFile(join(directory, "prometheus.yml"), config);
      await writeFile(
        join(directory, "rules.yml"),
        await readFile("infra/observability/orilla-rules.yml"),
      );
      const promPort = await port();
      await execute("podman", [
        "run",
        "-d",
        "--name",
        promName,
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
        "--storage.tsdb.path=/evidence/prom-data",
        `--web.listen-address=127.0.0.1:${promPort}`,
      ]);
      const query = async (expression: string) => {
        const r = await fetch(
          `http://127.0.0.1:${promPort}/api/v1/query?query=` +
            encodeURIComponent(expression),
        );
        return (await r.json()).data.result as Array<{
          metric: Record<string, string>;
          value: [number, string];
        }>;
      };
      const capacity = await until(
        () => query('SeaweedFS_volumeServer_resource{type="all"}'),
        (rows) => rows.length === 1 && Number(rows[0].value[1]) > 0,
      );
      expect(Object.keys(capacity[0].metric).sort()).toEqual([
        "__name__",
        "instance",
        "job",
        "type",
      ]);
      const available = await query(
        'SeaweedFS_volumeServer_resource{type="avail"}',
      );
      expect(available).toHaveLength(1);
      expect(Number(available[0].value[1])).toBeGreaterThanOrEqual(0);
      client = new S3Client({
        region: "us-east-1",
        endpoint: `http://127.0.0.1:${s3Port}`,
        forcePathStyle: true,
        credentials: {
          accessKeyId: env.S3_ACCESS_KEY,
          secretAccessKey: env.S3_SECRET_KEY,
        },
        maxAttempts: 1,
      });
      await until(
        async () => {
          await client!.send(new CreateBucketCommand({ Bucket: "video" }));
          return true;
        },
        (v) => v,
      );
      const bytes = Buffer.from("native-metrics-fixture");
      await client.send(
        new PutObjectCommand({
          Bucket: "video",
          Key: "private-object-identity-fixture",
          Body: bytes,
        }),
      );
      const object = await client.send(
        new GetObjectCommand({
          Bucket: "video",
          Key: "private-object-identity-fixture",
        }),
      );
      expect(await object.Body!.transformToByteArray()).toEqual(
        new Uint8Array(bytes),
      );
      const after = await (
        await fetch(`http://127.0.0.1:${metricsPort}/metrics`)
      ).text();
      expect(after).toContain("SeaweedFS_s3_request_total{");
      const series = await until(
        () => query('{job="orilla-storage"}'),
        (rows) =>
          rows.some(
            (row) => row.metric.__name__ === "SeaweedFS_master_is_leader",
          ),
      );
      expect(
        series.some((row) => row.metric.__name__.startsWith("SeaweedFS_s3_")),
      ).toBe(false);
      expect(
        series.every((row) =>
          Object.keys(row.metric).every((k) =>
            ["__name__", "job", "instance", "type"].includes(k),
          ),
        ),
      ).toBe(true);
      await execute("podman", ["stop", "--time", "20", name]);
      await until(
        () => query('up{job="orilla-storage"}'),
        (rows) => rows.length === 1 && rows[0].value[1] === "0",
      );
      expect(await query("SeaweedFS_volumeServer_resource")).toEqual([]);
    } finally {
      client?.destroy();
      await execute("podman", ["rm", "-f", promName]).catch(() => {});
      await execute("podman", ["rm", "-f", name]).catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  },
  90000,
);
