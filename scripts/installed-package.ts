import { createRequire } from "node:module";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

export async function installedPackage(
  name: string,
  from: ReturnType<typeof createRequire>,
) {
  for (const base of from.resolve.paths(name) ?? []) {
    try {
      const folder = await realpath(join(base, name));
      const pkg = JSON.parse(
        await readFile(join(folder, "package.json"), "utf8"),
      ) as {
        name: string;
        version: string;
        dependencies?: Record<string, string>;
      };
      if (pkg.name === name) return { folder, pkg };
    } catch {
      /* Continue through the caller's installed package search paths. */
    }
  }
  throw Error("Installed package metadata unavailable: " + name);
}
