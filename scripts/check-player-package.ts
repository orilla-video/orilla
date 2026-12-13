import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { checkInstalledLicense, consumerPackages } from "./package-consumer.js";

const run = promisify(execFile);
const root = process.cwd();
const dir = await mkdtemp(join(tmpdir(), "orilla-player-consumer-"));
try {
  const { archives, pack } = await consumerPackages(dir, [
    "react",
    "react-dom",
    "react-compiler-runtime",
    "@types/react",
    "@types/react-dom",
  ]);
  const archive = process.argv[2]
    ? resolve(process.argv[2])
    : await pack(resolve("dist/player"));
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  await run(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--package-lock=false",
      "--no-audit",
      "--no-fund",
      archive,
      ...archives,
    ],
    { cwd: dir },
  );
  await checkInstalledLicense(dir, "player");
  if (
    !(
      await realpath(join(dir, "node_modules/@orilla-video/player"))
    ).startsWith(dir + "/")
  )
    throw Error("Player consumer installation escaped the owned fixture.");
  await writeFile(
    join(dir, "consumer.tsx"),
    `
import {OrillaPlayer,type Playback,type AnalyticsOptions} from '@orilla-video/player';
import type {OrillaPlayerElement} from '@orilla-video/player/element';
import '@orilla-video/player/style.css';
const analytics:AnalyticsOptions={collectionKey:'public-key',collectionDomain:'collector.example',videoId:'example',assetId:'00000000-0000-0000-0000-000000000001'};
const descriptor:Playback={url:'https://media.example/master.m3u8',playbackId:'example',analytics};
export const example=<OrillaPlayer descriptor={descriptor}/>;
export const excluded=<OrillaPlayer descriptor={descriptor} analytics={false}/>;
export function play(element:OrillaPlayerElement){element.analyticsDisabled=true;return element.play();}
`,
  );
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        noUncheckedSideEffectImports: true,
        module: "NodeNext",
        moduleResolution: "NodeNext",
        jsx: "react-jsx",
        target: "ES2022",
      },
      include: ["consumer.tsx"],
    }),
  );
  await run(
    process.execPath,
    [
      resolve(root, "node_modules/typescript/bin/tsc"),
      "-p",
      join(dir, "tsconfig.json"),
    ],
    { cwd: dir },
  );
  await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
import assert from 'node:assert/strict';
import {readFile,access} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createElement} from 'react';
import {renderToString} from 'react-dom/server';
import {OrillaPlayer} from '@orilla-video/player';
const html=renderToString(createElement(OrillaPlayer,{descriptor:{url:'https://media.example/master.m3u8',playbackId:'ssr',analytics:{collectionKey:'public-key',collectionDomain:'collector.example'}}}));
assert.match(html,/orilla-player/);
assert.ok([...html.matchAll(/<button\\b[^>]*>/g)].every(([button])=>button.includes('type="button"')));
await access(fileURLToPath(import.meta.resolve('@orilla-video/player/element')));
await access(fileURLToPath(import.meta.resolve('@orilla-video/player/style.css')));
const notices=await readFile('node_modules/@orilla-video/player/THIRD_PARTY_NOTICES.txt','utf8');
for(const name of ['@videojs/react','@videojs/hlsjs-video','hls.js','react','react-dom','react-compiler-runtime','scheduler','mux-embed'])assert.ok(notices.includes(name));
`,
    ],
    { cwd: dir },
  );
  console.log(
    "Player tarball: offline external installation, strict NodeNext/CSS, SSR and notices passed.",
  );
} catch (error) {
  if (error && typeof error === "object" && "stdout" in error)
    console.error(String(error.stdout));
  throw error;
} finally {
  await rm(dir, { recursive: true, force: true });
}
