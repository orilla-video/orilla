import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  S3Client,
  CreateBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";

const execute = promisify(execFile);
const image =
  process.env.ORILLA_STORAGE_METRICS_IMAGE ??
  "docker.io/chrislusf/seaweedfs:4.48@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d";

it.skipIf(process.env.ORILLA_STORAGE_PRESSURE !== "1")(
  "configured native storage floor blocks writes while preserving reads/deletes and recovers with retained data",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "orilla-storage-pressure-"));
    const name = "orilla-storage-pressure-" + randomUUID();
    let phase = "setup";
    let running = false;
    let client: S3Client | undefined;
    const stop = async () => {
      client?.destroy();
      client = undefined;
      if (running) {
        await execute("podman", ["stop", "--time", "45", name]);
        await execute("podman", ["rm", name]);
        running = false;
      }
    };
    const start = async (floor: string) => {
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
          "STORAGE_MIN_FREE_PERCENT=" + floor,
          "--env",
          "STORAGE_METRICS_ENABLED=1",
          "--env",
          "GOMEMLIMIT=768MiB",
          "-p",
          "127.0.0.1::9324",
          "-p",
          "127.0.0.1::8333",
          image,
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
        {
          env: {
            ...process.env,
            S3_ACCESS_KEY: "fixture_access_0123456789",
            S3_SECRET_KEY: "fixture_secret_01234567890123456789",
          },
        },
      );
      running = true;
      const published = async (port: string) =>
        (await execute("podman", ["port", name, port])).stdout
          .trim()
          .split(":")
          .at(-1)!;
      const metrics = `http://127.0.0.1:${await published("9324")}/metrics`;
      client = new S3Client({
        region: "us-east-1",
        endpoint: `http://127.0.0.1:${await published("8333")}`,
        forcePathStyle: true,
        credentials: {
          accessKeyId: "fixture_access_0123456789",
          secretAccessKey: "fixture_secret_01234567890123456789",
        },
        maxAttempts: 1,
      });
      let body = "";
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          const response = await fetch(metrics, {
            signal: AbortSignal.timeout(1000),
          });
          body = await response.text();
          if (
            Number(
              body.match(
                /^SeaweedFS_volumeServer_resource\{[^\n]*type="all"[^\n]*\} (\S+)/m,
              )?.[1],
            ) > 0
          )
            break;
        } catch {
          /* Owned service is starting. */
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const reading = (kind: string) =>
        Number(
          body.match(
            new RegExp(
              '^SeaweedFS_volumeServer_resource\\{[^\\n]*type="' +
                kind +
                '"[^\\n]*\\} (\\S+)',
              "m",
            ),
          )?.[1],
        );
      expect(reading("all")).toBeGreaterThan(0);
      return reading("avail");
    };
    try {
      await mkdir(join(directory, "objects"));
      phase = "start healthy storage";
      expect(await start("0")).toBeGreaterThan(0);
      for (let attempt = 0; ; attempt++) {
        try {
          await client!.send(new CreateBucketCommand({ Bucket: "video" }), {
            abortSignal: AbortSignal.timeout(2000),
          });
          break;
        } catch (error) {
          if (attempt >= 50) throw error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      const bytes = Buffer.from("retained-under-pressure");
      const readRetained = async () => {
        const deadline = Date.now() + 30000;
        for (;;) {
          try {
            const object = await client!.send(
              new GetObjectCommand({ Bucket: "video", Key: "keep" }),
              { abortSignal: AbortSignal.timeout(1000) },
            );
            return await object.Body!.transformToByteArray();
          } catch (error) {
            // Native metrics can start before S3/filer recovery completes.
            if (Date.now() >= deadline) throw error;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
      };
      for (const Key of ["keep", "remove"])
        await client!.send(
          new PutObjectCommand({ Bucket: "video", Key, Body: bytes }),
        );
      await stop();
      phase = "start pressured storage";
      // Raising the floor above available space simulates pressure without filling a disk.
      expect(await start("100")).toBe(0);
      phase = "read under pressure";
      expect(await readRetained()).toEqual(new Uint8Array(bytes));
      phase = "delete under pressure";
      await client!.send(
        new DeleteObjectCommand({ Bucket: "video", Key: "remove" }),
      );
      await expect(
        client!.send(new HeadObjectCommand({ Bucket: "video", Key: "remove" })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
      phase = "refuse write under pressure";
      const refused = await client!
        .send(
          new PutObjectCommand({ Bucket: "video", Key: "new", Body: bytes }),
          { abortSignal: AbortSignal.timeout(15000) },
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(refused).toMatchObject({
        $metadata: { httpStatusCode: expect.any(Number) },
      });
      expect(
        (refused as { $metadata: { httpStatusCode: number } }).$metadata
          .httpStatusCode,
      ).toBeGreaterThanOrEqual(400);
      await expect(
        client!.send(new HeadObjectCommand({ Bucket: "video", Key: "new" })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
      await stop();
      phase = "restart recovered storage";
      expect(await start("0")).toBeGreaterThan(0);
      phase = "read recovered storage";
      expect(await readRetained()).toEqual(new Uint8Array(bytes));
      await expect(
        client!.send(new HeadObjectCommand({ Bucket: "video", Key: "remove" })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
      await client!.send(
        new PutObjectCommand({ Bucket: "video", Key: "new", Body: bytes }),
      );
      phase = "remove recovered fixtures";
      for (const Key of ["new", "keep"])
        await client!.send(new DeleteObjectCommand({ Bucket: "video", Key }));
    } catch (error) {
      throw new Error(`Owned storage pressure phase failed: ${phase}`, {
        cause: error,
      });
    } finally {
      await stop();
      await rm(directory, { recursive: true, force: true });
    }
  },
  180000,
);
