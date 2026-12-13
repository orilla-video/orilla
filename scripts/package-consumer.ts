import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { installedPackage } from "./installed-package.js";

const run = promisify(execFile);
export async function checkInstalledLicense(
  dir: string,
  name: "sdk" | "player",
) {
  const folder = join(dir, "node_modules", "@orilla-video", name);
  const metadata = JSON.parse(
    await readFile(join(folder, "package.json"), "utf8"),
  );
  const license = await readFile(join(folder, "LICENSE"));
  const expected = await readFile(join("packages", name, "LICENSE"));
  if (metadata.license !== "MIT" || !license.equals(expected))
    throw new Error(
      "Incorrect MIT license in the installed " + name + " package.",
    );
}

export async function consumerPackages(dir: string, names: string[]) {
  const packedDir = join(dir, "archives");
  await mkdir(packedDir);
  const archives: string[] = [];
  const pack = async (folder: string) => {
    const result = await run(
      "npm",
      [
        "pack",
        "--ignore-scripts",
        "--offline",
        "--json",
        "--pack-destination",
        packedDir,
      ],
      { cwd: folder },
    );
    return join(packedDir, JSON.parse(result.stdout)[0].filename);
  };
  // Supply installed peers/types as local tarballs, outside repository resolution.
  const seen = new Set<string>();
  const collect = async (
    name: string,
    from: ReturnType<typeof createRequire>,
  ) => {
    const { folder, pkg } = await installedPackage(name, from);
    const identity = pkg.name + "@" + pkg.version;
    if (seen.has(identity)) return;
    seen.add(identity);
    archives.push(await pack(folder));
    for (const dependency of Object.keys(pkg.dependencies ?? {}))
      await collect(dependency, createRequire(join(folder, "package.json")));
  };
  for (const name of names) await collect(name, createRequire(import.meta.url));
  return { archives, pack };
}
