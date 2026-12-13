import { execFile } from "node:child_process";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  AcceptanceError,
  check,
  type Installation,
} from "./standalone-browser.js";

// Use only known stage names and fixed messages. Build output often includes
// successful cached layers and may also contain signed URLs or credentials.
export function diagnosis(error: unknown) {
  const stdout = (error as { stdout?: unknown })?.stdout;
  const stage =
    typeof stdout === "string"
      ? stdout
          .split(/\r?\n/)
          .reverse()
          .find((line) =>
            /^Restore stage: (configure|build|create volumes|verify mounts|unpack database|unpack objects|start services)$/.test(
              line,
            ),
          )
      : undefined;
  return (stage ? stage + ". " : "") + failureReason(error);
}

function failureReason(error: unknown) {
  if (error instanceof AcceptanceError) return error.message;
  if (error instanceof Error && error.name === "TimeoutError")
    return "Timed out waiting for the browser.";
  const failure = error as { code?: unknown; stderr?: string; stdout?: string };
  if (failure?.code === "ENOENT")
    return "Required executable or file is missing.";
  const output =
    String(failure?.stderr ?? "") + " " + String(failure?.stdout ?? "");
  if (/Restore volume is not empty/.test(output))
    return "The new destination volume is not empty. Check volume copy-up settings.";
  if (/Unexpected storage mounts|Missing storage containers/.test(output))
    return "The recovery storage containers or volume mounts are missing or unexpected.";
  if (/No space left on device/i.test(output))
    return "Insufficient disk space on the container host.";
  if (/Initialization failed|Initialization timed out/.test(output))
    return "Initialization or migration failed.";
  const pending = output.match(
    /Services failed readiness \((init|seaweedfs|postgres|api|worker|webhooks|gateway|loopback)\)/,
  );
  if (pending) return `Readiness check failed for ${pending[1]}.`;
  if (/Services failed readiness|Not ready/.test(output))
    return "A required service did not become ready.";
  if (/bind: address already in use|port is already allocated/.test(output))
    return "A loopback port is occupied.";
  if (/backup failed|recovery material|original PostgreSQL image/i.test(output))
    return "Check backup file modes, checksums and PostgreSQL image.";
  if (
    /failed to (fetch|resolve)|ERR_PNPM|npm error|E: Unable to (fetch|locate)|failed to solve:/.test(
      output,
    )
  )
    return "Check the container build and package registry access.";
  return "Check the local engine, browser, ports and prerequisites. Raw errors are withheld.";
}
const run = promisify(execFile);
export type Engine = "podman" | "docker";
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  USER: process.env.USER,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  LANG: "C",
};
export async function command(
  root: string,
  file: string,
  args: string[],
  extra: NodeJS.ProcessEnv = {},
  timeout = 30000,
) {
  const { stdout } = await run(file, args, {
    cwd: root,
    env: { ...env, ...extra },
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function local(
  root: string,
  engine: Engine,
  args: string[],
  timeout?: number,
) {
  if (engine === "podman")
    return command(root, engine, ["--remote=false", ...args], {}, timeout);
  const endpoint = await command(root, "docker", [
    "context",
    "inspect",
    "default",
    "--format",
    "{{.Endpoints.docker.Host}}",
  ]);
  check(
    endpoint.startsWith("unix:///"),
    "Only a local Docker socket is allowed.",
  );
  return command(
    root,
    "docker",
    ["--context", "default", ...args],
    {},
    timeout,
  );
}

export async function markFixture(root: string) {
  const existing = await lstat(join(root, ".local/orilla")).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
  check(!existing, "Refusing to mark an existing installation as disposable.");
  await writeFile(join(root, ".orilla-verification"), await realpath(root), {
    flag: "wx",
    mode: 0o600,
  });
}

async function owned(root: string, engine: Engine) {
  const physical = await realpath(root);
  const read = (path: string) => readFile(join(physical, path), "utf8");
  check(
    (await read(".orilla-verification")) === physical,
    "Verification marker mismatch.",
  );
  const state = join(physical, ".local/orilla");
  check((await realpath(state)) === state, "Unexpected installation symlink.");
  const { name } = JSON.parse(await read(".local/orilla/deployment.json"));
  check(
    /^orilla-[a-f0-9]{24}$/.test(name) &&
      (await read(".local/orilla/owner")).trim() === physical + "\n" + engine,
    "Installation owner mismatch.",
  );
  return { name: name as string, physical };
}

async function containers(root: string, engine: Engine) {
  const { name, physical } = await owned(root, engine);
  const ids = await local(root, engine, [
    "ps",
    "-aq",
    "--no-trunc",
    "--filter",
    "label=com.docker.compose.project=" + name,
  ]);
  const result = new Map<string, string>();
  for (const id of ids.split(/\s+/).filter(Boolean)) {
    check(/^[a-f0-9]{64}$/.test(id), "Invalid container ID.");
    const labels = JSON.parse(
      await local(root, engine, [
        "inspect",
        "--format",
        "{{json .Config.Labels}}",
        id,
      ]),
    );
    const service = labels["com.docker.compose.service"];
    check(
      labels["com.docker.compose.project"] === name &&
        labels["com.docker.compose.project.working_dir"] === physical &&
        typeof service === "string" &&
        !result.has(service),
      "Container ownership mismatch.",
    );
    result.set(service, id);
  }
  return result;
}

// Read only the private fixture's database via its Unix socket. No host DB URL.
export async function inventory(root: string, engine: Engine) {
  const id = (await containers(root, engine)).get("postgres");
  check(id, "Missing fixture database.");
  const query = `SELECT
    (SELECT count(*) FROM dashboard_users),
    (SELECT count(*) FROM memberships WHERE role='admin'),
    (SELECT count(*) FROM organizations),
    (SELECT count(*) FROM tenants),
    (SELECT count(*) FROM environments),
    (SELECT count(*) FROM assets),
    (SELECT count(*) FROM deployment_bootstrap_state),
    to_regclass('operator_allocations') IS NOT NULL`;
  const result = await local(root, engine, [
    "exec",
    id,
    "psql",
    "-XAt",
    "-U",
    "video",
    "-d",
    "video",
    "-c",
    query,
  ]);
  check(
    /^1\|1\|1\|1\|1\|1\|1\|[tf]$/.test(result),
    "Duplicate or missing accounts, workspaces or assets.",
  );
  return result.endsWith("|t");
}

export async function stopFixtureWorker(root: string, engine: Engine) {
  const worker = (await containers(root, engine)).get("worker");
  check(worker, "Missing video worker.");
  await local(root, engine, ["stop", worker]);
}

export async function cleanupFixture(root: string, engine: Engine) {
  try {
    await lstat(join(root, ".local/orilla"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const { name } = await owned(root, engine);
  const inspect = (...args: string[]) => local(root, engine, args);
  const ids = await containers(root, engine);
  // Removing both verification stacks can contend on rootless storage locks.
  // Give the engine time to remove every owned container before its volumes.
  if (ids.size)
    await local(root, engine, ["rm", "-f", ...ids.values()], 120_000);
  for (const kind of ["volume", "network"] as const) {
    const names = await inspect(
      kind,
      "ls",
      "--filter",
      "label=com.docker.compose.project=" + name,
      "--format",
      "{{.Name}}",
    );
    const allowed =
      kind === "volume"
        ? ["postgres-data", "objects", "worker-scratch"]
        : ["default", "ingress"];
    for (const resource of names.split(/\s+/).filter(Boolean)) {
      check(
        allowed.some((key) => resource === name + "_" + key),
        "Unrecognized fixture resource.",
      );
      const labels = JSON.parse(
        await inspect(
          kind,
          "inspect",
          "--format",
          "{{json .Labels}}",
          resource,
        ),
      );
      check(
        labels["com.docker.compose.project"] === name,
        "Storage or network ownership mismatch.",
      );
      await inspect(kind, "rm", resource);
    }
  }
  const tags = (
    await inspect("images", "--format", "{{.Repository}}:{{.Tag}}")
  ).split("\n");
  for (const target of ["gateway", "storage", "app"]) {
    const tag = "localhost/orilla-" + target + ":" + name;
    if (tags.includes(tag)) await inspect("image", "rm", "--no-prune", tag);
  }
}

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) =>
    server.on("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return String(port);
}

const sources = [
  "apps",
  "packages",
  "scripts",
  "infra",
  "Dockerfile",
  "README.md",
  ".dockerignore",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "tsconfig.server.json",
  "compose.production.yml",
];
export async function prepare(root: string, baseline?: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (baseline) {
    check(
      /^[a-f0-9]{7,40}$/.test(baseline),
      "Use a local commit SHA for the baseline.",
    );
    const commit = await command(process.cwd(), "git", [
      "rev-parse",
      "--verify",
      baseline + "^{commit}",
    ]);
    check(commit.startsWith(baseline), "Unexpected baseline revision.");
    const path = join(root, "baseline.tar");
    await command(process.cwd(), "git", [
      "archive",
      "--output",
      path,
      commit,
      "--",
      ...sources,
    ]);
    await command(root, "tar", ["-xf", path]);
    await rm(path);
  }
  for (const source of baseline
    ? [
        "orilla",
        ".dockerignore",
        "scripts/setup-deployment.ts",
        "scripts/orilla-recovery.sh",
        "scripts/compose.restore.yml",
        "Dockerfile",
      ]
    : ["orilla", ...sources]) {
    await cp(resolve(source), join(root, source), {
      recursive: true,
      filter: async (path) => {
        if (
          [
            "node_modules",
            "dist",
            "build",
            ".local",
            ".git",
            ".astro",
            ".impeccable",
            "verify-core-cloud.ts",
          ].includes(basename(path)) ||
          /^\.(?!dockerignore$)|\.(pem|key|tgz|log|p12|pfx)$/.test(
            basename(path),
          )
        )
          return false;
        check(
          !(await lstat(path)).isSymbolicLink(),
          "Refusing a symlink in the build inputs.",
        );
        return true;
      },
    });
  }
}

export async function newFixture(
  directory: string,
  engine: Engine,
  baseline?: string,
) {
  const root = await mkdtemp(join(directory, "Core checkout "));
  await prepare(root, baseline);
  await markFixture(root);
  const port = await freePort();
  let storage = await freePort();
  while (storage === port) storage = await freePort();
  const launch = async (...args: string[]) =>
    command(
      root,
      "./orilla",
      args,
      { ORILLA_ENGINE: engine, ORILLA_PORT: port, ORILLA_S3_PORT: storage },
      1200000,
    );
  const read = async (): Promise<Installation> => {
    const { physical } = await owned(root, engine);
    const state = join(physical, ".local/orilla");
    for (const name of [
      "",
      "credentials.json",
      "deployment.json",
      "compose.env",
      "s3.json",
    ]) {
      const info = await lstat(join(state, name));
      check(
        (name ? info.isFile() : info.isDirectory()) &&
          (info.mode & 0o777) === (name ? 0o600 : 0o700) &&
          info.uid === process.getuid?.() &&
          info.gid === process.getgid?.(),
        "Unexpected deployment ownership or permissions.",
      );
    }
    const credentials = JSON.parse(
      await readFile(join(state, "credentials.json"), "utf8"),
    );
    return {
      origin: "http://127.0.0.1:" + port,
      s3Origin: "http://127.0.0.1:" + storage,
      credentials,
    };
  };
  return { root, launch, read };
}

export async function temporaryRoot() {
  return mkdtemp(join(await realpath(tmpdir()), "orilla verification "));
}

export async function shouldRefuse(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    if (typeof (error as { code?: unknown }).code === "number") return;
    throw error;
  }
  throw new AcceptanceError("The installer accepted an invalid operation.");
}

// Replace only generated build inputs inside the marked disposable tree.
// Keep the owner marker, original installation directory and volumes intact.
export async function replaceSources(root: string, engine: Engine) {
  await owned(root, engine);
  for (const source of sources)
    await rm(join(root, source), { recursive: true });
  await prepare(root);
}

/** A successful migration alone does not prove the API and workers were replaced. */
export async function installedImages(root: string, engine: Engine) {
  const { name } = await owned(root, engine);
  const services = await containers(root, engine);
  const result: Record<string, string> = {};
  const inspect = (...args: string[]) =>
    local(root, engine, args).then((value) => value.replace(/^sha256:/, ""));
  for (const [target, users] of Object.entries({
    app: ["init", "api", "worker", "webhooks"],
    storage: ["seaweedfs"],
    gateway: ["gateway"],
  })) {
    const built = await inspect(
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      "localhost/orilla-" + target + ":" + name,
    );
    check(/^[a-f0-9]{64}$/.test(built), "Missing built image.");
    for (const user of users) {
      const id = services.get(user);
      check(
        id &&
          (await inspect("inspect", "--format", "{{.Image}}", id)) === built,
        "Service still uses an earlier image.",
      );
    }
    result[target] = built;
  }
  return result;
}
