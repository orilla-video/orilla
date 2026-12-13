import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Orilla } from "../packages/sdk/src/index.js";

const execute = promisify(execFile);
const runtime = process.env.CONTAINER_RUNTIME ?? "podman";
if (!["podman", "docker"].includes(runtime))
  throw new Error("Unsupported container runtime.");
const project = "orillasmoke" + randomBytes(4).toString("hex");
const directory = resolve(".local/deployment-validation", project);
const secretDirectory = resolve(".local/deployments", project);
await mkdir(directory, { recursive: true, mode: 0o700 });
let sequence = 0,
  created = false;
const composePrefix = runtime === "podman" ? [] : ["compose"];
const composeCommand = runtime === "podman" ? "podman-compose" : "docker";
const composeArgs = [
  "--env-file",
  join(secretDirectory, "compose.env"),
  "-f",
  "compose.production.yml",
];
async function command(
  file: string,
  args: string[],
  label: string,
  timeout = 600_000,
) {
  try {
    const result = await execute(file, args, {
      timeout,
      maxBuffer: 24 * 1024 ** 2,
    });
    await writeFile(
      join(directory, `${++sequence}-${label}.log`),
      result.stdout + result.stderr,
      { mode: 0o600 },
    );
    return result.stdout;
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    await writeFile(
      join(directory, `${++sequence}-${label}.log`),
      (failure.stdout ?? "") + (failure.stderr ?? ""),
      { mode: 0o600 },
    );
    throw new Error(`${label} failed; private diagnostics: ${directory}`);
  }
}
const compose = (args: string[], label: string, timeout?: number) =>
  command(
    composeCommand,
    [...composePrefix, ...composeArgs, ...args],
    label,
    timeout,
  );
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const base = "http://127.0.0.1:18080",
  s3Origin = "http://localhost:18338";
async function request(path: string, init?: RequestInit, status = 200) {
  const response = await fetch(new URL(path, base), {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  check(
    response.status === status,
    `HTTP ${response.status}; expected ${status} for ${new URL(path, base).pathname}`,
  );
  return response;
}
async function waitForReady() {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      if (
        (
          await fetch(base + "/health/ready", {
            signal: AbortSignal.timeout(3000),
          })
        ).status === 200
      )
        return;
    } catch {
      /* startup */
    }
    await pause(1000);
  }
  throw new Error("Stack readiness deadline exceeded.");
}
try {
  await command(
    process.execPath,
    [
      "--import",
      "tsx",
      "scripts/setup-deployment.ts",
      "--name",
      project,
      "--s3-origin",
      s3Origin,
    ],
    "setup",
  );
  await compose(["config"], "compose-config");
  created = true;
  console.log(
    `Building isolated project ${project}; private logs: ${directory}`,
  );
  // Sequential targets avoid Podman's duplicate concurrent builds of the shared app.
  for (const service of ["init", "gateway", "seaweedfs"])
    await compose(["build", service], `build-${service}`, 1_200_000);
  await compose(["up", "-d"], "up");
  await waitForReady();
  const secrets = JSON.parse(
    await readFile(join(secretDirectory, "credentials.json"), "utf8"),
  );
  const auth = { authorization: "Bearer " + secrets.apiKey };
  const json = (
    body: unknown,
    headers: Record<string, string> = {},
  ): RequestInit => ({
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const login = await request(
    "/dashboard/login",
    json(
      { email: secrets.email, password: secrets.password },
      { origin: base },
    ),
  );
  const session = await login.json();
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  check(
    session.csrf && cookie.startsWith("orilla_session="),
    "Login did not create a session.",
  );
  await request("/dashboard/session", { headers: { cookie } });
  await request(
    "/dashboard/logout",
    { method: "POST", headers: { cookie, origin: base } },
    403,
  );
  await request(
    "/v1/assets",
    { headers: { authorization: "Bearer invalid" } },
    401,
  );
  const html = await (await request("/")).text();
  const bundle = html.match(/src="([^"]+\.js)"/)?.[1];
  check(
    bundle && !html.includes("/@vite"),
    "Panel is not a compiled static application.",
  );
  await request(bundle!);
  await request(
    "/",
    {
      method: "OPTIONS",
      headers: {
        origin: base,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    },
    204,
  );
  const collection = await (
    await request(
      "/v1/data/collection-keys",
      json({ name: "Deployment smoke" }, auth),
      201,
    )
  ).json();
  const now = Date.now();
  await request(
    "/",
    json({
      metadata: { transmission_timestamp: now },
      events: [
        {
          env_key: collection.data.collection_key,
          view_id: project,
          view_sequence_number: 1,
          viewer_time: now,
          event: "playerready",
          video_id: "deployment-fixture",
        },
      ],
    }),
    204,
  );
  const source = join(directory, "source.mp4");
  await command(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-y",
      source,
    ],
    "fixture",
  );
  const bytes = await readFile(source);
  const upload = await (
    await request(
      "/v1/uploads",
      json(
        {
          filename: "source.mp4",
          title: "Isolated deployment",
          contentType: "video/mp4",
          sizeBytes: bytes.length,
        },
        { ...auth, "idempotency-key": project },
      ),
      201,
    )
  ).json();
  const sign = async (method: string, partNumber?: number) =>
    (
      await (
        await request(
          `/v1/uploads/${upload.uploadId}/sign`,
          json(
            {
              method,
              key: upload.key,
              uploadId: upload.s3UploadId,
              ...(partNumber ? { partNumber } : {}),
            },
            auth,
          ),
        )
      ).json()
    ).url as string;
  const signed = await sign("PUT", 1);
  check(
    new URL(signed).origin === s3Origin,
    "Signed upload leaked an internal storage address.",
  );
  const preflight = await fetch(signed, {
    method: "OPTIONS",
    headers: {
      origin: base,
      "access-control-request-method": "PUT",
      "access-control-request-headers": "content-type",
    },
  });
  check(
    preflight.ok &&
      preflight.headers.get("access-control-allow-origin") === base,
    "Public S3 CORS failed.",
  );
  const part = await fetch(signed, {
    method: "PUT",
    body: bytes,
    headers: { "content-length": String(bytes.length) },
  });
  check(part.ok && part.headers.get("etag"), "Public signed upload failed.");
  const list = await fetch(await sign("GET"));
  check(
    list.ok && (await list.text()).includes("<PartNumber>1</PartNumber>"),
    "Multipart resume listing failed.",
  );
  const complete = await fetch(await sign("POST"), {
    method: "POST",
    body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${part.headers.get("etag")}</ETag></Part></CompleteMultipartUpload>`,
  });
  check(
    complete.ok && !(await complete.text()).includes("<Error>"),
    "Multipart completion failed.",
  );
  await request(
    `/v1/uploads/${upload.uploadId}/complete`,
    { method: "POST", headers: auth },
    202,
  );
  const sdk = new Orilla({
    baseURL: base,
    tokenId: secrets.tokenId,
    tokenSecret: secrets.tokenSecret,
  });
  let ready = false;
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    const asset = await sdk.assets.retrieve(upload.assetId);
    check(asset.status !== "errored", "Media worker failed encoding.");
    if (asset.status === "ready") {
      ready = true;
      break;
    }
    await pause(1000);
  }
  check(ready, "Media processing deadline exceeded.");
  const sharing = await (
    await request(`/v1/assets/${upload.assetId}/sharing`, json({}, auth), 201)
  ).json();
  const master = new URL(`/stream/${sharing.id}.m3u8`, base);
  const masterBody = await (await request(master.href)).text();
  const child = masterBody
    .split("\n")
    .find((line: string) => line.trim() && !line.startsWith("#"));
  check(child, "Missing HLS variant.");
  const variant = new URL(child!, master);
  const variantBody = await (await request(variant.href)).text();
  const segment = variantBody
    .split("\n")
    .find((line: string) => line.trim() && !line.startsWith("#"));
  check(segment, "Missing HLS media segment.");
  const segmentURL = new URL(segment!, variant);
  const media = await request(segmentURL.href);
  check((await media.arrayBuffer()).byteLength > 100, "Empty HLS segment.");
  const ranged = await request(
    segmentURL.href,
    { headers: { range: "bytes=0-31" } },
    206,
  );
  check(
    (await ranged.arrayBuffer()).byteLength === 32 &&
      ranged.headers.get("content-range")?.startsWith("bytes 0-31/"),
    "Proxy Range handling failed.",
  );
  const embed = await (await request(sharing.embedUrl)).text();
  const embedBundle = embed.match(/src="([^"]+\.js[^"]*)"/)?.[1];
  check(embedBundle, "Iframe bundle missing.");
  await request(embedBundle!);
  await request(`/v1/assets/${upload.assetId}/master-access`, {
    ...json({ master_access: "temporary" }, auth),
    method: "PUT",
  });
  const rendition = await (
    await request(
      `/v1/assets/${upload.assetId}/renditions`,
      json({ resolution: "highest" }, auth),
      201,
    )
  ).json();
  let masterURL: string | undefined, downloadURL: string | undefined;
  const downloadDeadline = Date.now() + 120_000;
  while (Date.now() < downloadDeadline) {
    const masterState = await (
      await request(`/v1/assets/${upload.assetId}/master-access`, {
        headers: auth,
      })
    ).json();
    const files = await (
      await request(`/v1/assets/${upload.assetId}/renditions`, {
        headers: auth,
      })
    ).json();
    check(
      masterState.data.master?.status !== "errored" &&
        !files.data.some(
          (file: { status: string }) => file.status === "errored",
        ),
      "Download worker failed.",
    );
    if (masterState.data.master?.status === "ready")
      masterURL = masterState.data.master.url;
    if (
      files.data.some(
        (file: { id: string; status: string }) =>
          file.id === rendition.data.id && file.status === "ready",
      )
    ) {
      downloadURL = (
        await (
          await request(
            `/v1/assets/${upload.assetId}/renditions/${rendition.data.id}/download`,
            { headers: auth },
          )
        ).json()
      ).url;
    }
    if (masterURL && downloadURL) break;
    await pause(1000);
  }
  check(masterURL && downloadURL, "Download processing deadline exceeded.");
  for (const url of [masterURL, downloadURL]) {
    check(
      (await request(url, { method: "HEAD" })).headers
        .get("content-type")
        ?.includes("video/mp4"),
      "Download returned panel HTML.",
    );
    const range = await request(url, { headers: { range: "bytes=0-31" } }, 206);
    check(
      (await range.arrayBuffer()).byteLength === 32,
      "Download Range failed.",
    );
    const invalid = new URL(url);
    invalid.searchParams.set("token", "invalid");
    await request(invalid.href, undefined, 401);
  }
  const before = await compose(
    [
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "video",
      "-d",
      "video",
      "-Atc",
      "SELECT (SELECT count(*) FROM dashboard_users),(SELECT count(*) FROM memberships),(SELECT count(*) FROM api_keys),(SELECT count(*) FROM access_tokens)",
    ],
    "counts-before",
  );
  await compose(["run", "--rm", "init"], "repeat-init");
  const after = await compose(
    [
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "video",
      "-d",
      "video",
      "-Atc",
      "SELECT (SELECT count(*) FROM dashboard_users),(SELECT count(*) FROM memberships),(SELECT count(*) FROM api_keys),(SELECT count(*) FROM access_tokens)",
    ],
    "counts-after",
  );
  check(
    before.trim() === after.trim(),
    "Initialization duplicated accounts or credentials.",
  );
  // Recreate containers while retaining volumes, as a cold start/redeploy does.
  await compose(["down"], "stop-preserving-volumes", 120_000);
  await compose(["up", "-d"], "restart-preserving-volumes");
  await waitForReady();
  check(
    (await sdk.assets.retrieve(upload.assetId)).status === "ready",
    "Restart lost the asset.",
  );
  await request(segmentURL.href);
  await request(
    "/dashboard/logout",
    {
      method: "POST",
      headers: { cookie, origin: base, "x-csrf-token": session.csrf },
    },
    204,
  );
  for (const service of ["api", "worker", "webhooks"]) {
    const probe = String.raw`
      import {readFile,writeFile,unlink} from 'node:fs/promises';
      let readOnly=false;
      try{await writeFile('/app/root-write-probe','fixture');}catch(e){if(e.code==='EROFS')readOnly=true;else throw e;}
      if(process.env.TMPDIR==='/work'){await writeFile('/work/scratch-probe','fixture');await unlink('/work/scratch-probe');}
      const read=async path=>(await readFile(path,'utf8')).trim();
      const status=await read('/proc/self/status');
      console.log(JSON.stringify({uid:process.getuid(),bootstrap:Object.keys(process.env).filter(k=>k.startsWith('BOOTSTRAP_')),readOnly,cpu:await read('/sys/fs/cgroup/cpu.max'),memory:await read('/sys/fs/cgroup/memory.max'),pids:await read('/sys/fs/cgroup/pids.max'),noCapabilities:/CapEff:\s+0+\n/.test(status),noNewPrivileges:/NoNewPrivs:\s+1\n/.test(status)}));
    `;
    const env = await compose(
      ["exec", "-T", service, "node", "--input-type=module", "--eval", probe],
      `environment-${service}`,
    );
    const state = JSON.parse(env.trim());
    check(
      state.uid !== 0 &&
        state.bootstrap.length === 0 &&
        state.readOnly &&
        state.noCapabilities &&
        state.noNewPrivileges,
      "Application identity, root permissions or bootstrap isolation failed.",
    );
    check(
      state.cpu ===
        (service === "worker" ? "200000 100000" : "100000 100000") &&
        state.memory === (service === "worker" ? "2147483648" : "805306368") &&
        state.pids === (service === "worker" ? "256" : "128"),
      "Compose resource limits are not effective.",
    );
  }
  const proxyLogs = await compose(
    ["logs", "--no-color", "gateway"],
    "proxy-privacy",
  );
  for (const secret of [
    secrets.password,
    secrets.apiKey,
    secrets.tokenSecret,
    new URL(signed).searchParams.get("X-Amz-Signature"),
  ])
    check(
      !secret || !proxyLogs.includes(secret),
      "Gateway logged a credential.",
    );
  await writeFile(
    join(directory, "proof.json"),
    JSON.stringify(
      {
        project,
        runtime,
        loginCSRF: true,
        staticPanel: true,
        sdk: true,
        publicMultipartCORS: true,
        ffmpegReady: true,
        hlsRange: true,
        iframe: true,
        downloadMasterValidInvalidRange: true,
        analyticsIngestion: true,
        invalidAuth: true,
        idempotentInit: true,
        persistentColdRestart: true,
        nonRoot: true,
        readOnly: true,
        resourceLimits: true,
        bootstrapIsolation: true,
        proxyPrivacy: true,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  console.log("Isolated deployment workflow passed.");
} catch (error) {
  if (created)
    await compose(["logs", "--no-color"], "failure-runtime").catch(() => {});
  console.error(
    error instanceof Error ? error.message : "Deployment smoke failed.",
  );
  process.exitCode = 1;
} finally {
  if (created) {
    try {
      await compose(
        ["down", "--volumes", "--remove-orphans"],
        "cleanup",
        120_000,
      );
    } catch {
      console.error(
        `Cleanup incomplete for owned project ${project}; keep its private configuration for recovery.`,
      );
      process.exitCode = 1;
    }
  }
  if (process.exitCode !== 1)
    await rm(secretDirectory, { recursive: true, force: true });
}
