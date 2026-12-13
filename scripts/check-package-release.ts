import { resolve } from "node:path";
import { verifyPackageRelease } from "./package-release-manifest.js";
if (!process.argv[2]) throw Error("Pass a retained package release directory.");
const release = await verifyPackageRelease(resolve(process.argv[2]));
console.log(
  `Retained package hashes verified for source ${release.source_commit}. Consumer checks were recorded during preparation; not rerun.`,
);
