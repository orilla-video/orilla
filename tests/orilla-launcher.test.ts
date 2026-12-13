import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { beforeEach, afterEach, it, expect } from "vitest";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "Orilla launch "));
  copyFileSync("orilla", join(root, "orilla"));
  mkdirSync(join(root, ".local"), { mode: 0o700 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(command: string, options: Record<string, string> = {}) {
  return spawnSync("./orilla", [command], {
    cwd: root,
    encoding: "utf8",
    timeout: 5000,
    env: { HOME: root, PATH: root + ":" + process.env.PATH, ...options },
  });
}
// Keep these refusal tests independent of the host daemon. No engine mutation is allowed.
function engine() {
  writeFileSync(
    join(root, "docker"),
    `#!/bin/sh
case "$*" in
  "--context default info"|"--context default compose version") exit 0 ;;
  *) touch unexpected; exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
}
it("shows help offline and refuses an unavailable local daemon", () => {
  writeFileSync(join(root, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  expect(run("help").status).toBe(0);
  expect(
    run("up", { DOCKER_HOST: "tcp://invalid.example:1234" }).stderr,
  ).toMatch(/local docker/);
});
it("serializes writers and leaves stale locks for the operator", () => {
  engine();
  mkdirSync(join(root, ".local/orilla.lock"));
  for (const action of ["up", "start", "stop"])
    expect(run(action).stderr).toMatch(/operation is in progress/);
});
it("does not regenerate credentials for partial, lost or linked state", () => {
  engine();
  const path = join(root, ".local/orilla");
  writeFileSync(path + "-project", "prior");
  expect(run("up").stderr).toMatch(/Missing installation/);
  symlinkSync(root, path);
  expect(run("up").status).not.toBe(0);
  rmSync(path);
  mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(path, "compose.env"), "preserve");
  expect(run("up").stderr).toMatch(/Incomplete/);
  expect(readFileSync(join(path, "compose.env"), "utf8")).toBe("preserve");
});
it("validates new port pairs before generating files or starting services", () => {
  engine();
  for (const port of ["00", "80", "random", "65536", "18338"]) {
    expect(run("up", { ORILLA_PORT: port }).stderr).toMatch(/port/i);
  }
  expect(() => readFileSync(join(root, "unexpected"))).toThrow();
  expect(run("start").stderr).toMatch(/No installation/);
});
