import { it, expect } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  readFile,
  stat,
  rm,
  mkdir,
  readdir,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
const execute = promisify(execFile);
const setup = (name: string, ...args: string[]) =>
  execute(process.execPath, [
    "--import",
    "tsx",
    "scripts/setup-deployment.ts",
    "--name",
    name,
    ...args,
  ]);
const digest = (data: string) =>
  createHash("sha256").update(data).digest("hex");

it("refuses existing incomplete deployment directories without replacing or adding files", async () => {
  for (const partial of [false, true]) {
    const name = "dpl-" + randomUUID().replaceAll("-", ""),
      dir = join(".local/deployments", name);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (partial)
        await writeFile(
          join(dir, "compose.env"),
          "EXISTING_CONFIGURATION=preserve\n",
          { mode: 0o600 },
        );
      const before = await readdir(dir);
      await expect(setup(name)).rejects.toThrow(/incomplete/i);
      expect(await readdir(dir)).toEqual(before);
      if (partial)
        expect(await readFile(join(dir, "compose.env"), "utf8")).toBe(
          "EXISTING_CONFIGURATION=preserve\n",
        );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

it("generates private deployment credentials once, preserves them on repeat, and refuses conflicting setup", async () => {
  const name = "dpl-" + randomUUID().replaceAll("-", ""),
    dir = join(".local/deployments", name);
  try {
    const result = await setup(name);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    const hashes: string[] = [];
    for (const file of [
      "compose.env",
      "s3.json",
      "credentials.json",
      "deployment.json",
    ]) {
      expect((await stat(join(dir, file))).mode & 0o777).toBe(0o600);
      hashes.push(digest(await readFile(join(dir, file), "utf8")));
    }
    const credentials = JSON.parse(
      await readFile(join(dir, "credentials.json"), "utf8"),
    );
    for (const key of ["password", "apiKey", "tokenSecret"]) {
      if (!credentials[key] || credentials[key].length < 24)
        throw new Error("Missing strong generated credential");
      if ((result.stdout + result.stderr).includes(credentials[key]))
        throw new Error("Setup leaked a secret");
    }
    await setup(name);
    const after: string[] = [];
    for (const file of [
      "compose.env",
      "s3.json",
      "credentials.json",
      "deployment.json",
    ])
      after.push(digest(await readFile(join(dir, file), "utf8")));
    expect(after).toEqual(hashes);
    await expect(
      setup(name, "--origin", "https://different.example.test"),
    ).rejects.toThrow(/already exists/);
    expect(digest(await readFile(join(dir, "compose.env"), "utf8"))).toBe(
      hashes[0],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("rejects unsafe paths, malformed public origins and invalid port pairs before writing files", async () => {
  await expect(setup("../escape")).rejects.toThrow();
  const name = "dpl-" + randomUUID().replaceAll("-", ""),
    dir = join(".local/deployments", name);
  try {
    for (const args of [
      ["--origin", "http://user:fixture@localhost"],
      ["--s3-origin", "http://localhost/storage"],
      ["--app-port", "0"],
      ["--app-port", "18338"],
    ])
      await expect(setup(name, ...args)).rejects.toThrow();
    await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.runIf(process.env.CONTAINER_RUNTIME)(
  "uses a distinct production project without requiring an operator -p flag",
  async () => {
    const name = "dpl-" + randomUUID().replaceAll("-", ""),
      dir = join(".local/deployments", name);
    try {
      await setup(name);
      const runtime = process.env.CONTAINER_RUNTIME!;
      const command = runtime === "podman" ? "podman-compose" : "docker";
      const args = [
        ...(runtime === "podman" ? [] : ["compose"]),
        "--env-file",
        join(dir, "compose.env"),
        "-f",
        "compose.production.yml",
        "config",
      ];
      const result = await execute(command, args);
      const projectName = result.stdout.match(/^name:\s*["']?([^\s"']+)/m)?.[1];
      expect(projectName).toBe(name + "-production");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
