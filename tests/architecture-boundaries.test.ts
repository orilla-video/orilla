import { describe, it, expect } from "vitest";
import {
  checkDependency,
  sourceDependencies,
} from "../scripts/check-architecture.js";
describe("dependency boundaries", () => {
  it("rejects server implementation even when imported only as a browser type", () => {
    expect(
      checkDependency(
        "apps/web/src/features/library/Library.tsx",
        "../../../../../packages/core/types",
      ),
    ).not.toBeNull();
    expect(
      checkDependency("packages/player/src/index.ts", "node:fs"),
    ).not.toBeNull();
  });
  it("accepts public contracts and feature-local modules", () => {
    expect(
      checkDependency(
        "apps/web/src/features/library/Library.tsx",
        "../../../../../packages/contracts/library",
      ),
    ).toBeNull();
    expect(
      checkDependency(
        "apps/web/src/features/library/Library.tsx",
        "./AssetDetail",
      ),
    ).toBeNull();
  });
  it("rejects inverse shared dependencies", () => {
    expect(
      checkDependency(
        "packages/core/assets/media.ts",
        "../../../apps/api/src/app.js",
      ),
    ).not.toBeNull();
    expect(
      checkDependency(
        "apps/web/src/shared/api/client.ts",
        "../../features/library/Library",
      ),
    ).not.toBeNull();
  });
  it("finds static, reexport, dynamic and type imports", () => {
    expect(
      sourceDependencies(
        "sample.ts",
        `import type {Asset} from './a';export * from './b';const c=import('./c');type D=import('./d').D;`,
      ),
    ).toEqual(["./a", "./b", "./c", "./d"]);
  });
});
