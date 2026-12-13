import { writeFile, copyFile, readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { installedPackage } from "./installed-package.js";
await copyFile("packages/player/package.json", "dist/player/package.json");
await writeFile("dist/player/types/style.css.d.ts", "export {};\n");
await copyFile("packages/player/LICENSE", "dist/player/LICENSE");
await copyFile("packages/player/README.md", "dist/player/README.md");

const require = createRequire(import.meta.url);
const seen = new Set<string>(),
  licenses: string[] = [];
async function collect(name: string, from: ReturnType<typeof createRequire>) {
  const { folder, pkg } = await installedPackage(name, from);
  const identity = pkg!.name + "@" + pkg!.version;
  if (seen.has(identity)) return;
  seen.add(identity);
  const files = (await readdir(folder)).filter((f) =>
    /^(licen[cs]e|notice)(\..*)?$/i.test(f),
  );
  // react-compiler-runtime's published tarball omits the React repository LICENSE.
  if (!files.some((f) => /^licen[cs]e/i.test(f))) {
    if (name !== "react-compiler-runtime")
      throw new Error("License missing: " + identity);
    licenses.push(
      identity +
        "\n" +
        (await readFile(
          join(dirname(require.resolve("react/package.json")), "LICENSE"),
          "utf8",
        )),
    );
  } else
    licenses.push(
      identity +
        "\n" +
        (
          await Promise.all(files.map((f) => readFile(join(folder, f), "utf8")))
        ).join("\n"),
    );
  const nested = createRequire(join(folder, "package.json"));
  for (const dependency of Object.keys(pkg!.dependencies ?? {}))
    await collect(dependency, nested);
}
for (const name of [
  "@videojs/react",
  "@videojs/hlsjs-video",
  "mux-embed",
  "react",
  "react-dom",
])
  await collect(name, require);
await writeFile("dist/player/THIRD_PARTY_NOTICES.txt", licenses.join("\n\n"));

// CSS is a separate public export; declarations should not import an absent CSS file.
const declarations = await readFile(
  "dist/player/types/VideoPlayer.d.ts",
  "utf8",
);
await writeFile(
  "dist/player/types/VideoPlayer.d.ts",
  declarations.replace(/^import ['\"]\.\/player\.css['\"];?\n/m, ""),
);
