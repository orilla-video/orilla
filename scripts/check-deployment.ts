import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";

const execute = promisify(execFile);
const runtime = process.env.CONTAINER_RUNTIME ?? "podman";
if (!["docker", "podman"].includes(runtime))
  throw new Error("Use CONTAINER_RUNTIME=docker or podman.");
const image =
  process.env.DEPLOYMENT_IMAGE ?? "localhost/orilla-runtime:validation";
await mkdir(".local/deployment-validation", { recursive: true, mode: 0o700 });
if (!process.argv.includes("--reuse-image")) {
  const build = await execute(
    runtime,
    ["build", "-f", "Dockerfile", "--target", "app", "-t", image, "."],
    { maxBuffer: 16 * 1024 ** 2 },
  );
  await writeFile(
    ".local/deployment-validation/build.log",
    build.stdout + build.stderr,
    { mode: 0o600 },
  );
}
const probe = String.raw`
  import {writeFile,readFile} from 'node:fs/promises';
  import {execFileSync} from 'node:child_process';
  if(process.getuid()===0)throw new Error('Runtime is root');
  let readOnly=false;
  try{await writeFile('/app/should-not-be-writable','fixture');}catch(e){if(e.code==='EROFS')readOnly=true;else throw e;}
  if(!readOnly)throw new Error('Application root is writable');
  await writeFile('/tmp/writable-fixture','temporary');
  await import('./apps/api/src/app.js');
  const ffmpeg=execFileSync('ffmpeg',['-version'],{encoding:'utf8'}).split('\n')[0];
  if(!ffmpeg.includes('7.1.5'))throw new Error('Unexpected FFmpeg version');
  const cpu=(await readFile('/sys/fs/cgroup/cpu.max','utf8')).trim();
  const memory=(await readFile('/sys/fs/cgroup/memory.max','utf8')).trim();
  const pids=(await readFile('/sys/fs/cgroup/pids.max','utf8')).trim();
  if(cpu.startsWith('max')||memory!=='536870912'||pids!=='128')throw new Error('Resource limits are not enforced');
  console.log(JSON.stringify({node:process.version,uid:process.getuid(),readOnly,compiledApiImport:true,ffmpeg,cpu,memory,pids}));
`;
const result = await execute(
  runtime,
  [
    "run",
    "--rm",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=128",
    "--memory=512m",
    "--cpus=1",
    "--tmpfs=/tmp:rw,noexec,nosuid,size=64m",
    image,
    "node",
    "--input-type=module",
    "--eval",
    probe,
  ],
  { maxBuffer: 1024 ** 2 },
);
const report = JSON.parse(result.stdout.trim());
await writeFile(
  ".local/deployment-validation/image-proof.json",
  JSON.stringify(report, null, 2) + "\n",
  { mode: 0o600 },
);
console.log(JSON.stringify(report));
