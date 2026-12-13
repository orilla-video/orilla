import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdir,
  lstat,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  integrity,
  sha256,
  verifyPackageRelease,
  type PackageArtifact,
  type PackageRelease,
} from "./package-release-manifest.js";

const execute = promisify(execFile);
const root = process.cwd();
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: process.env.LANG ?? "C.UTF-8",
  CI: "true",
  npm_config_offline: "true",
  npm_config_update_notifier: "false",
  PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
};
const git = async (args: string[]) =>
  (await execute("git", args, { cwd: root })).stdout.trim();
if (await git(["status", "--porcelain", "--untracked-files=all"])) {
  console.error(
    "Package preparation requires a committed, clean worktree; generated ignored files are allowed.",
  );
  process.exit(1);
}
const commit = await git(["rev-parse", "HEAD"]);
const parent = resolve(root, ".local/package-releases");
await mkdir(parent, { recursive: true, mode: 0o700 });
const destination = join(parent, commit);
let existing = false;
try {
  existing = (await lstat(destination)).isDirectory();
  if (!existing) throw Error("Invalid retained package directory.");
} catch (error) {
  if (
    !error ||
    typeof error !== "object" ||
    !("code" in error) ||
    error.code !== "ENOENT"
  ) {
    console.error(
      "Existing package candidate cannot be reused; it was left unchanged.",
    );
    process.exit(1);
  }
}
if (existing) {
  try {
    if ((await verifyPackageRelease(destination)).source_commit !== commit)
      throw Error();
  } catch {
    console.error(
      "Existing package candidate failed integrity verification; it was left unchanged.",
    );
    process.exit(1);
  }
  console.log(
    `Existing package hashes verified at ${destination}; reusing retained archives without repeating builds or consumer checks.`,
  );
  process.exit(0);
}
const work = await mkdtemp(join(parent, ".prepare-"));
const source = join(work, "source"),
  staged = join(work, "artifacts");
const logPath = join(parent, `prepare-${commit}-${randomUUID()}.log`);
let log = "",
  destinationOwned = false,
  published = false;
const run = async (command: string, args: string[], cwd: string) => {
  log += `\n${command} ${args.join(" ")}\n`;
  try {
    const result = await execute(command, args, {
      cwd,
      env,
      maxBuffer: 8 * 1024 * 1024,
    });
    log += result.stdout + result.stderr;
    return result.stdout;
  } catch (error) {
    if (error && typeof error === "object") {
      if ("stdout" in error) log += String(error.stdout);
      if ("stderr" in error) log += String(error.stderr);
    }
    throw Error("Package preparation command failed.");
  }
};
try {
  await mkdir(source);
  await mkdir(staged);
  await run(
    "git",
    ["archive", "--format=tar", "--output", join(work, "source.tar"), commit],
    root,
  );
  await run("tar", ["-xf", join(work, "source.tar"), "-C", source], root);
  // Only tracked source is exported: no runtime.json, env files or local images.
  // Reuse installed build tools without installing or modifying dependencies.
  await symlink(
    resolve(root, "node_modules"),
    join(source, "node_modules"),
    "dir",
  );
  console.log(`Building package source snapshot ${commit}.`);
  const lockHash = sha256(await readFile(join(source, "pnpm-lock.yaml")));
  const installedLock = join(root, "node_modules/.pnpm/lock.yaml");
  if (sha256(await readFile(installedLock)) !== lockHash)
    throw Error(
      "Installed dependency lock does not match the source snapshot.",
    );
  await run("pnpm", ["build:sdk"], source);
  await run("pnpm", ["build:player"], source);
  const artifacts: PackageArtifact[] = [];
  for (const folder of ["packages/sdk", "dist/player"]) {
    const output = JSON.parse(
      await run(
        "npm",
        [
          "pack",
          "--ignore-scripts",
          "--offline",
          "--json",
          "--pack-destination",
          staged,
        ],
        join(source, folder),
      ),
    )[0];
    const bytes = await readFile(join(staged, output.filename));
    if (integrity(bytes) !== output.integrity)
      throw Error("Packed archive integrity mismatch.");
    artifacts.push({
      name: output.name,
      version: output.version,
      filename: output.filename,
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
      integrity: integrity(bytes),
      files: output.files.map((file: { path: string }) => file.path).sort(),
    });
  }
  const sdk = artifacts.find((a) => a.name === "@orilla-video/sdk");
  const player = artifacts.find((a) => a.name === "@orilla-video/player");
  if (!sdk || !player) throw Error("Expected package inventory unavailable.");
  await run("pnpm", ["check:sdk", join(staged, sdk.filename)], source);
  console.log("Retained SDK archive passed its external consumer checks.");
  await run("pnpm", ["check:player", join(staged, player.filename)], source);
  console.log("Retained player archive passed its external consumer checks.");
  const installedLockHash = sha256(await readFile(installedLock));
  if (installedLockHash !== lockHash)
    throw Error(
      "Installed dependency lock changed during package preparation.",
    );
  const release: PackageRelease = {
    schema: 1,
    source_commit: commit,
    source_tree: await git(["rev-parse", commit + "^{tree}"]),
    lockfile_sha256: lockHash,
    installed_lockfile_sha256: installedLockHash,
    tools: {
      node: process.version,
      pnpm: (await run("pnpm", ["--version"], source)).trim(),
      npm: (await run("npm", ["--version"], source)).trim(),
    },
    publication: "not-performed",
    verification: { sdk: "passed", player: "passed" },
    artifacts,
  };
  await writeFile(
    join(staged, "manifest.json"),
    JSON.stringify(release, null, 2) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    join(staged, "SHA256SUMS"),
    artifacts.map((a) => `${a.sha256}  ${a.filename}\n`).join(""),
    { mode: 0o600 },
  );
  await verifyPackageRelease(staged);
  // Exclusive ownership prevents a second run from overwriting this candidate.
  await mkdir(destination, { mode: 0o700 });
  destinationOwned = true;
  for (const artifact of artifacts)
    await rename(
      join(staged, artifact.filename),
      join(destination, artifact.filename),
    );
  await rename(join(staged, "SHA256SUMS"), join(destination, "SHA256SUMS"));
  await rename(
    join(staged, "manifest.json"),
    join(destination, "manifest.json"),
  );
  published = true;
  console.log(
    `Verified local package release retained at ${destination}. No registry publication performed.`,
  );
} catch (error) {
  log +=
    "\n" +
    (error instanceof Error ? error.message : "Package preparation failed.") +
    "\n";
  console.error(
    `Package release preparation failed; private diagnostics: ${logPath}`,
  );
  process.exitCode = 1;
} finally {
  await writeFile(logPath, log, { mode: 0o600 });
  if (destinationOwned && !published)
    await rm(destination, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
}
