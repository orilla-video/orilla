import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
const load = (mode: string, id = "") =>
  spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      "import { config } from './packages/core/infrastructure/config.ts'; console.log(config.installationId)",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ORILLA_ADMINISTRATION_MODE: mode,
        ORILLA_INSTALLATION_ID: id,
      },
    },
  );
it("rejects unknown administration modes instead of granting standalone access", () => {
  const r = load("typo");
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("Invalid ORILLA_ADMINISTRATION_MODE");
});
it("requires a stable UUID to start managed mode", () => {
  for (const id of ["", "invalid"]) {
    const r = load("managed", id);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("ORILLA_INSTALLATION_ID");
  }
  expect(load("managed", "4b1d7281-d8e6-4d16-a788-6c59f5bc1946").status).toBe(
    0,
  );
  expect(load("standalone").status).toBe(0);
});
it("canonicalizes the configured installation UUID for stable wire identity", () => {
  const id = "4B1D7281-D8E6-4D16-A788-6C59F5BC1946";
  const result = load("managed", id);
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe(id.toLowerCase());
});
