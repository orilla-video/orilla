import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

// Test failure handling without a daemon. verify:standalone exercises the real
// volumes, source resumption and login/media reads in the restored stack.
const harness = `
set -eu
umask 077
state=.local/orilla
project=source
die() { echo "$*" >&2; exit 1; }
configure() {
  project=target
  mkdir -p "$state"
  echo "DEPLOYMENT_NAME=$project" > "$state/compose.env"
  echo "SIGNING_SECRET=fresh" >> "$state/compose.env"
  echo "APP_PORT=20000" >> "$state/compose.env"
}
container_id() { echo "$project-$1"; }
ensure_new() { [ "$FAIL" != collision ] || die "Occupied"; }
seal_config() { :; }
build_images() { :; }
compose() { echo "$*" >>calls; }
wait_ready() { echo ready >>calls; }
up() { echo up >>calls; }
engine() {
  echo "$1" >>calls
  case "$1" in
    inspect)
      case "$3" in
        *postgresql*) echo "\${project}_postgres-data" ;;
        *Destination*) echo "\${project}_objects" ;;
        *Status*) echo exited ;;
        *ExitCode*)
          if [ "$FAIL" = unclean ] && [ "$4" = source-seaweedfs ]; then echo 137; else echo 0; fi ;;
        *) echo image ;;
      esac ;;
    ps) if [ "$FAIL" = busy ]; then echo occupied; fi ;;
    run)
      case "$*" in
        *objects*ro*) [ "$FAIL" != snapshot ] || return 2; echo tar ;;
        *objects*rw*) [ "$FAIL" != extraction ] || return 3; cat >/dev/null ;;
        *postgres-data*ro*) echo tar ;;
        *) cat >/dev/null ;;
      esac ;;
    start) echo "$2" >>calls ;;
  esac
}
. "$1"
"$2" "$3" "$4"
`;

let root: string, source: string, target: string, data: string, keys: string;

function run(
  action: "backup" | "restore",
  fail = "",
  cwd = action === "backup" ? source : target,
) {
  const result = spawnSync(
    "sh",
    [
      "-c",
      harness,
      "test",
      resolve("scripts/orilla-recovery.sh"),
      "recovery_" + action,
      data,
      keys,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, FAIL: fail },
    },
  );
  expect(result.stdout + result.stderr).not.toContain("fixture-only");
  return result;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orilla recovery "));
  source = join(root, "source");
  target = join(root, "target");
  data = join(root, "data");
  keys = join(root, "keys");
  mkdirSync(target);
  const config = join(source, ".local/orilla");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, "compose.env"),
    "DEPLOYMENT_NAME=source\nSIGNING_SECRET=fixture-only\nAPP_PORT=18080\n",
  );
  for (const name of ["credentials", "deployment", "s3"])
    writeFileSync(join(config, name + ".json"), "{}");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.each(["snapshot", "busy", "unclean"])(
  "resumes all original services and refuses to mark a failed %s complete",
  (failure) => {
    expect(run("backup", failure).status).not.toBe(0);
    const calls = readFileSync(join(source, "calls"), "utf8");
    for (const service of [
      "postgres",
      "seaweedfs",
      "worker",
      "webhooks",
      "api",
      "gateway",
    ])
      expect(calls).toContain("start\nsource-" + service);
    expect(calls).toMatch(/source-gateway\nready\n$/);
    expect(existsSync(join(keys, "SHA256SUMS"))).toBe(false);
  },
);

it.each(["missing", "corrupt", "wrong keys", "symlink", "unsafe permissions"])(
  "rejects %s before creating the target",
  (failure) => {
    expect(run("backup").status).toBe(0);
    const file = join(data, "objects.tar");
    if (failure === "missing") rmSync(file);
    if (failure === "corrupt") appendFileSync(file, "bad");
    if (failure === "wrong keys")
      appendFileSync(join(keys, "credentials.json"), "wrong");
    if (failure === "symlink") {
      rmSync(file);
      symlinkSync(join(data, "postgres.tar"), file);
    }
    if (failure === "unsafe permissions")
      chmodSync(join(keys, "credentials.json"), 0o644);
    expect(run("restore").status).not.toBe(0);
    expect(existsSync(join(target, ".local"))).toBe(false);
  },
);

it("refuses occupied backup paths, installations and resource collisions", () => {
  expect(run("backup").status).toBe(0);
  expect(run("backup").status).not.toBe(0);
  expect(run("restore", "", source).status).not.toBe(0);
  expect(run("restore", "collision").status).not.toBe(0);
  expect(existsSync(join(target, "calls"))).toBe(false);
});

it("blocks startup on partial extraction and retains the source", () => {
  expect(run("backup").status).toBe(0);
  expect(run("restore", "extraction").status).not.toBe(0);
  expect(existsSync(join(target, ".local/orilla/restore-pending"))).toBe(true);
  expect(readFileSync(join(target, "calls"), "utf8")).not.toMatch(/^up$/m);
  expect(run("restore").status).not.toBe(0);
  expect(
    readFileSync(join(source, ".local/orilla/compose.env"), "utf8"),
  ).toContain("DEPLOYMENT_NAME=source");
});

it("keeps credentials private while using fresh origins and volumes", () => {
  expect(run("backup").status).toBe(0);
  expect(statSync(keys).mode & 0o777).toBe(0o700);
  expect(statSync(join(keys, "compose.env")).mode & 0o777).toBe(0o600);
  expect(run("restore").status).toBe(0);
  const config = join(target, ".local/orilla");
  expect(readFileSync(join(config, "compose.env"), "utf8")).toBe(
    "DEPLOYMENT_NAME=target\nSIGNING_SECRET=fixture-only\nAPP_PORT=20000\n",
  );
  expect(existsSync(join(config, "isolated"))).toBe(true);
  expect(existsSync(join(config, "restore-pending"))).toBe(false);
});
