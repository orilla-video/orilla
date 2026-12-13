import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);
let directory: string;
const integration = it.skipIf(process.env.ORILLA_METRICS_PROMETHEUS !== "1");
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "orilla-seaweed-entrypoint-"));
  await writeFile(
    join(directory, "upstream.sh"),
    `#!/bin/sh
set -eu
[ -z "\${S3_ACCESS_KEY+x}" ]
[ -z "\${S3_SECRET_KEY+x}" ]
[ -s /tmp/video-s3.json ]
[ "$(stat -c %a /tmp/video-s3.json)" = 600 ]
printf '%s\\n' "$@"
`,
    { mode: 0o700 },
  );
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});
async function entrypoint(enabled?: string, minimumFreePercent?: string) {
  const args = [
    "run",
    "--rm",
    "--entrypoint",
    "/bin/sh",
    "--network",
    "none",
    "--userns=keep-id",
    "--user",
    "1000:1000",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=16m,mode=1777",
    "--security-opt",
    "label=disable",
    "-v",
    resolve("infra/seaweed-production-entrypoint.sh") +
      ":/orilla-entrypoint.sh:ro",
    "-v",
    join(directory, "upstream.sh") + ":/entrypoint.sh:ro",
    "--env",
    "S3_ACCESS_KEY",
    "--env",
    "S3_SECRET_KEY",
  ];
  if (enabled !== undefined) args.push("--env", "STORAGE_METRICS_ENABLED");
  if (minimumFreePercent !== undefined)
    args.push("--env", "STORAGE_MIN_FREE_PERCENT");
  args.push(
    process.env.ORILLA_STORAGE_METRICS_IMAGE ??
      "docker.io/chrislusf/seaweedfs:4.48@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d",
    "/orilla-entrypoint.sh",
    "server",
    "-dir=/data",
  );
  return execute("podman", args, {
    env: {
      ...process.env,
      S3_ACCESS_KEY: "fixture_access_0123456789",
      S3_SECRET_KEY: "fixture_secret_01234567890123456789",
      STORAGE_METRICS_ENABLED: enabled ?? "",
      STORAGE_MIN_FREE_PERCENT: minimumFreePercent ?? "",
    },
  });
}
integration(
  "keeps native metrics disabled by default while preserving private credential generation",
  async () => {
    const result = await entrypoint();
    expect(result.stdout.trim().split("\n")).toEqual(["server", "-dir=/data"]);
  },
);
integration(
  "enables only the fixed internal native metrics listener when the overlay opts in",
  async () => {
    const result = await entrypoint("1");
    expect(result.stdout.trim().split("\n")).toEqual([
      "server",
      "-dir=/data",
      "-metricsPort=9324",
      "-metricsIp=0.0.0.0",
    ]);
  },
);
integration(
  "rejects a malformed opt-in instead of silently disabling observation",
  async () => {
    await expect(entrypoint("yes")).rejects.toMatchObject({
      code: 1,
      stderr: "Invalid storage metrics setting.\n",
    });
  },
);

integration.each(["0", "5", "99", "100"])(
  "passes the validated %s percent floor to native storage without exposing credentials",
  async (floor) => {
    const result = await entrypoint("1", floor);
    expect(result.stdout.trim().split("\n")).toEqual([
      "server",
      "-dir=/data",
      "-metricsPort=9324",
      "-metricsIp=0.0.0.0",
      `-volume.minFreeSpace=${floor}`,
    ]);
  },
);

integration.each(["-1", "101", "1.5", "5%", "05", " 5", "5\n", "5,10", "1GiB"])(
  "refuses invalid floor %j before starting storage",
  async (floor) => {
    await expect(entrypoint(undefined, floor)).rejects.toMatchObject({
      code: 1,
      stderr: "Invalid storage free-space floor.\n",
    });
  },
);
