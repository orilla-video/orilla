import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

export type PackageArtifact = {
  name: "@orilla-video/sdk" | "@orilla-video/player";
  version: string;
  filename: string;
  bytes: number;
  sha256: string;
  integrity: string;
  files: string[];
};
export type PackageRelease = {
  schema: 1;
  source_commit: string;
  source_tree: string;
  lockfile_sha256: string;
  installed_lockfile_sha256: string;
  tools: { node: string; pnpm: string; npm: string };
  publication: "not-performed";
  verification: { sdk: "passed"; player: "passed" };
  artifacts: PackageArtifact[];
};
export const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export const integrity = (bytes: Uint8Array) =>
  "sha512-" + createHash("sha512").update(bytes).digest("base64");

/** Integrity of retained files, not registry state, signatures or runtime acceptance. */
export async function verifyPackageRelease(
  folder: string,
): Promise<PackageRelease> {
  const stat = await lstat(join(folder, "manifest.json"));
  if (!stat.isFile() || stat.size > 1024 * 1024)
    throw Error("Invalid package release manifest.");
  const release = JSON.parse(
    await readFile(join(folder, "manifest.json"), "utf8"),
  ) as PackageRelease;
  if (
    release.schema !== 1 ||
    !/^[a-f0-9]{40}$/.test(release.source_commit) ||
    !/^[a-f0-9]{40}$/.test(release.source_tree) ||
    !/^[a-f0-9]{64}$/.test(release.lockfile_sha256) ||
    release.installed_lockfile_sha256 !== release.lockfile_sha256 ||
    release.publication !== "not-performed" ||
    release.verification?.sdk !== "passed" ||
    release.verification?.player !== "passed" ||
    !Array.isArray(release.artifacts) ||
    release.artifacts.length !== 2 ||
    release.artifacts
      .map((a) => a.name)
      .sort()
      .join(",") !== "@orilla-video/player,@orilla-video/sdk"
  )
    throw Error("Invalid package release manifest.");
  for (const artifact of release.artifacts) {
    if (
      !/^\d+\.\d+\.\d+$/.test(artifact.version) ||
      artifact.filename !==
        artifact.name.replace("@", "").replace("/", "-") +
          "-" +
          artifact.version +
          ".tgz"
    )
      throw Error("Invalid package release archive path.");
    const path = join(folder, artifact.filename);
    const stat = await lstat(path);
    if (
      !stat.isFile() ||
      stat.size > 64 * 1024 * 1024 ||
      stat.size !== artifact.bytes
    )
      throw Error("Invalid package release archive.");
    const bytes = await readFile(path);
    if (
      sha256(bytes) !== artifact.sha256 ||
      integrity(bytes) !== artifact.integrity
    )
      throw Error("Package release archive integrity mismatch.");
  }
  return release;
}
