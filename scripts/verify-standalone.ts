import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { chromium, type Browser } from "@playwright/test";
import {
  AcceptanceError,
  check,
  exercise,
  type Step,
} from "./standalone-browser.js";
import {
  cleanupFixture,
  command,
  inventory,
  installedImages,
  local,
  newFixture,
  replaceSources,
  shouldRefuse,
  stopFixtureWorker,
  temporaryRoot,
  type Engine,
} from "./standalone-fixture.js";

const { values } = parseArgs({
  options: { "upgrade-from": { type: "string" } },
});
const baseline = values["upgrade-from"];
const engine = process.env.ORILLA_ENGINE ?? "docker";
check(engine === "docker" || engine === "podman", "Choose docker or podman.");
check(
  !baseline || /^[0-9a-f]{7,40}$/.test(baseline),
  "Use a local commit SHA.",
);
const started = Date.now();
const versions: Record<string, string> = { node: process.version };
const checks: {
  label: string;
  status: "passed" | "failed";
  durationMs: number;
  reason?: string;
}[] = [];
const omitted = new Set([
  "Installation",
  "First video",
  "Upgrade",
  "Repeated up and restart",
  "Cold backup",
  "Recovery",
  "Revocation",
]);
function diagnosis(error: unknown) {
  if (error instanceof AcceptanceError) return error.message;
  if (error instanceof Error && error.name === "TimeoutError")
    return "Timed out waiting for the browser.";
  const failure = error as { code?: unknown; stderr?: string; stdout?: string };
  if (failure?.code === "ENOENT")
    return "Required executable or file is missing.";
  const output =
    String(failure?.stderr ?? "") + " " + String(failure?.stdout ?? "");
  if (/Initialization failed|Initialization timed out/.test(output))
    return "Initialization or migration failed.";
  if (/Services failed readiness|Not ready/.test(output))
    return "A required service did not become ready.";
  if (/bind: address already in use|port is already allocated/.test(output))
    return "A loopback port is occupied.";
  if (/backup failed|recovery material|original PostgreSQL image/i.test(output))
    return "Check backup file modes, checksums and PostgreSQL image.";
  if (/failed to (fetch|resolve)|ERR_PNPM|npm error|apt-get/.test(output))
    return "Check the container build and package registry access.";
  return "Check the local engine, browser, ports and prerequisites. Raw errors are withheld.";
}
const step: Step = async (label, operation) => {
  console.log("Checking", label);
  const start = Date.now();
  try {
    const result = await operation();
    checks.push({ label, status: "passed", durationMs: Date.now() - start });
    return result;
  } catch (error) {
    const reason = diagnosis(error);
    checks.push({
      label,
      status: "failed",
      durationMs: Date.now() - start,
      reason,
    });
    console.error(label + " failed.", reason);
    throw error;
  }
};
function phase(name: string) {
  omitted.delete(name);
  return (<T>(label: string, operation: () => Promise<T>) =>
    step(name + " / " + label, operation)) satisfies Step;
}

async function tools(runtime: Engine) {
  const cwd = process.cwd();
  const version = (s: string) => s.match(/\d+(?:\.\d+){1,3}/)?.[0] ?? "unknown";
  versions.ffmpeg = version(await command(cwd, "ffmpeg", ["-version"]));
  versions.playwright = version(
    JSON.parse(
      await readFile("node_modules/@playwright/test/package.json", "utf8"),
    ).version,
  );
  versions[runtime] = version(await local(cwd, runtime, ["--version"]));
  versions.compose = version(
    runtime === "podman"
      ? await command(cwd, "docker-compose", ["version", "--short"])
      : await local(cwd, runtime, ["compose", "version", "--short"]),
  );
}

async function negativeRecovery(
  restore: (...args: string[]) => Promise<string>,
  data: string,
  keys: string,
) {
  const file = join(data, "objects.tar");
  const length = (await stat(file)).size;
  await rename(file, file + ".missing");
  try {
    await shouldRefuse(() => restore("restore", data, keys));
  } finally {
    await rename(file + ".missing", file);
  }
  await appendFile(file, "x");
  try {
    await shouldRefuse(() => restore("restore", data, keys));
  } finally {
    await truncate(file, length);
  }
}

await mkdir(".local", { recursive: true, mode: 0o700 });
check((await lstat(".local")).isDirectory(), "Unsafe report directory.");
const output = await mkdtemp(".local/standalone-");
const directory = await temporaryRoot();
let browser: Browser | undefined;
let segmentSha256: string | undefined;
const roots: string[] = [];
try {
  await step("Developer tools and local engine", () => tools(engine));
  browser = await step("Launch Chromium", () =>
    chromium.launch({
      executablePath:
        process.env.PLAYWRIGHT_CHROMIUM_PATH ?? chromium.executablePath(),
      timeout: 30000,
    }),
  );
  versions.chromium = browser.version();
  const file = join(directory, "synthetic.mp4");
  await step("Generate local video", () =>
    command(directory, "ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "8",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-preset",
      "veryfast",
      "-threads",
      "2",
      "-c:a",
      "aac",
      file,
    ]),
  );
  const install = phase("Installation");
  const source = await install(
    "Copy build inputs to a clean path with spaces",
    () => newFixture(directory, engine, baseline),
  );
  roots.push(source.root);
  await install("Run ./orilla up and verify readiness", async () => {
    await source.launch("up");
    await source.launch("doctor");
  });
  const original = await install(
    "Private configuration ownership and modes",
    source.read,
  );
  const initial = await install("Running services match built images", () =>
    installedImages(source.root, engine),
  );
  versions.initialApp = initial.app;
  const first = phase("First video");
  const snapshot = await exercise(browser, original, file, first);
  segmentSha256 = snapshot.sha256;
  const migrated = await first("Unique database records", () =>
    inventory(source.root, engine),
  );
  const data = join(directory, "data"),
    keys = join(directory, "keys");
  await phase("Cold backup")(
    "Stop writers, back up, resume and check the original",
    async () => {
      await source.launch("backup", data, keys);
      await source.launch("doctor");
    },
  );
  if (baseline) {
    const upgrade = phase("Upgrade");
    await upgrade(
      "Stop services, replace build inputs and migrate existing volumes",
      async () => {
        await source.launch("stop");
        await replaceSources(source.root, engine);
        await source.launch("up");
        check(
          await inventory(source.root, engine),
          "Operator schema not present after upgrade.",
        );
        const candidate = await installedImages(source.root, engine);
        versions.upgradedApp = candidate.app;
        check(
          initial.app !== candidate.app,
          "Expected an application image change.",
        );
        if (!migrated) console.log("Verified creation of operator schema.");
      },
    );
    await exercise(
      browser,
      await upgrade("Read upgraded credentials", source.read),
      file,
      upgrade,
      snapshot,
    );
  }
  const restart = phase("Repeated up and restart");
  await restart(
    "Repeat up, stop and start, then check health and schema",
    async () => {
      await source.launch("up");
      await source.launch("stop");
      await source.launch("start");
      await source.launch("doctor");
      check(
        await inventory(source.root, engine),
        "Operator schema not present.",
      );
      await installedImages(source.root, engine);
      const response = await fetch(
        original.origin + "/operator/v1/capabilities",
        { redirect: "manual", signal: AbortSignal.timeout(10000) },
      );
      check(
        response.status === 404,
        "Standalone unexpectedly exposes operator capabilities.",
      );
    },
  );
  await restart(
    "Detect stopped worker and restart without rebuilding",
    async () => {
      await stopFixtureWorker(source.root, engine);
      await shouldRefuse(() => source.launch("doctor"));
      await source.launch("start");
      await source.launch("doctor");
    },
  );
  const current = await restart(
    "Identical saved credentials and origins",
    async () => {
      const result = await source.read();
      check(
        isDeepStrictEqual(original, result),
        "Persistent configuration changed.",
      );
      return result;
    },
  );
  await exercise(browser, current, file, restart, snapshot);
  const restore = phase("Recovery");
  const target = await restore("Create separate recovery destination", () =>
    newFixture(directory, engine),
  );
  roots.push(target.root);
  await restore(
    "Reject occupied destination, incomplete backup and corrupted archive",
    async () => {
      await shouldRefuse(() => source.launch("restore", data, keys));
      await negativeRecovery(target.launch, data, keys);
    },
  );
  const restored = await restore(
    "Restore onto new volumes, verify schema and identities",
    async () => {
      await target.launch("restore", data, keys);
      await target.launch("doctor");
      await installedImages(target.root, engine);
      const result = await target.read();
      check(
        (await inventory(target.root, engine)) &&
          result.origin !== original.origin &&
          isDeepStrictEqual(result.credentials, original.credentials),
        "Unexpected restored schema, ports or credentials.",
      );
      return result;
    },
  );
  await exercise(browser, restored, file, restore, snapshot, true);
  await exercise(browser, current, file, phase("Revocation"), snapshot, true);
} catch (error) {
  if (!checks.some((check) => check.status === "failed")) {
    const reason = diagnosis(error);
    checks.push({
      label: "Verification",
      status: "failed",
      durationMs: Date.now() - started,
      reason,
    });
    console.error("Verification failed.", reason);
  }
  process.exitCode = 1;
} finally {
  const cleanup = await Promise.allSettled([
    step("Close browser", async () => browser?.close()),
    ...roots.map((root, i) =>
      step("Remove verified fixture " + (i + 1), () =>
        cleanupFixture(root, engine),
      ),
    ),
  ]);
  if (cleanup.some((item) => item.status === "rejected")) {
    process.exitCode = 1;
    console.error("Cleanup failed. Private recovery path:", directory);
  } else {
    await step("Remove temporary files", () =>
      rm(directory, { recursive: true }),
    ).catch(() => {
      process.exitCode = 1;
    });
  }
  const report = {
    versions,
    baseline,
    segmentSha256,
    durationMs: Date.now() - started,
    checks,
    omitted: [...omitted],
  };
  const path = join(output, "report.json");
  await writeFile(path, JSON.stringify(report, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  console.log(
    process.exitCode
      ? "Standalone verification failed."
      : "Standalone verification passed.",
    "Report:",
    path,
  );
}
