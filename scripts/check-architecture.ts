import { readdir, readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "@babel/parser";

export type Violation = { file: string; specifier: string; rule: string };
const builtins = new Set(
  builtinModules.flatMap((name) => [name, `node:${name}`]),
);
export function checkDependency(
  file: string,
  specifier: string,
): Violation | null {
  const target = specifier.startsWith(".")
    ? relative(process.cwd(), resolve(dirname(file), specifier)).replaceAll(
        "\\",
        "/",
      )
    : specifier;
  const browser =
    file.startsWith("apps/web/src/") ||
    file.startsWith("apps/embed/src/") ||
    file.startsWith("packages/player/src/");
  let rule = "";
  if (
    browser &&
    (builtins.has(specifier) ||
      /^(packages\/(core|media)\/|apps\/(api|worker)\/)/.test(target))
  )
    rule =
      "Browser code consumes public contracts and browser packages, never server implementation.";
  else if (file.startsWith("packages/") && target.startsWith("apps/"))
    rule = "Shared packages must not depend on applications.";
  else if (
    file.startsWith("apps/web/src/shared/") &&
    /^apps\/web\/src\/(app|features)\//.test(target)
  )
    rule =
      "Shared web modules must not depend on application composition or features.";
  return rule ? { file, specifier, rule } : null;
}
export function sourceDependencies(file: string, source: string): string[] {
  const ast = parse(source, {
      sourceType: "unambiguous",
      plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
      createImportExpressions: true,
    }),
    found: string[] = [];
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as Record<string, unknown>;
    if (
      [
        "ImportDeclaration",
        "ExportNamedDeclaration",
        "ExportAllDeclaration",
        "ImportExpression",
        "TSImportType",
      ].includes(String(node.type))
    ) {
      const source = (node.source ?? node.argument) as
        | Record<string, unknown>
        | undefined;
      if (typeof source?.value === "string") found.push(source.value);
    }
    if (node.type === "CallExpression") {
      const callee = node.callee as Record<string, unknown>,
        arg = (node.arguments as Array<Record<string, unknown>>)?.[0];
      if (
        (callee.type === "Import" ||
          (callee.type === "Identifier" && callee.name === "require")) &&
        typeof arg?.value === "string"
      )
        found.push(arg.value);
    }
    for (const child of Object.values(node)) visit(child);
  }
  visit(ast);
  return found;
}
async function files(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true });
  return (
    await Promise.all(
      entries
        .filter(
          (e) =>
            ![
              "node_modules",
              "dist",
              "build",
              ".astro",
              ".impeccable",
            ].includes(e.name),
        )
        .map((e) =>
          e.isDirectory()
            ? files(`${path}/${e.name}`)
            : /\.(ts|tsx)$/.test(e.name)
              ? [`${path}/${e.name}`]
              : [],
        ),
    )
  ).flat();
}
export async function checkArchitecture() {
  const violations: Violation[] = [];
  for (const file of [...(await files("apps")), ...(await files("packages"))])
    for (const specifier of sourceDependencies(
      file,
      await readFile(file, "utf8"),
    )) {
      const violation = checkDependency(file, specifier);
      if (violation) violations.push(violation);
    }
  return violations;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const violations = await checkArchitecture();
  for (const item of violations)
    console.error(`${item.file}: ${item.specifier}\n  ${item.rule}`);
  console.log(`Architecture: ${violations.length} forbidden dependencies.`);
  if (violations.length) process.exitCode = 1;
}
