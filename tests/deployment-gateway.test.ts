import { beforeAll, afterAll, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);
const runtime = process.env.CONTAINER_RUNTIME ?? "podman";
const gatewayImage = process.env.DEPLOYMENT_GATEWAY_IMAGE;
const apiImage =
  process.env.DEPLOYMENT_IMAGE ?? "localhost/orilla-runtime:validation";
const name = "orillaproxy" + randomBytes(4).toString("hex");
let base: string;
const run = (args: string[]) =>
  execute(runtime, args, { timeout: 20000, maxBuffer: 1024 ** 2 });
beforeAll(async () => {
  if (!gatewayImage) return;
  await run(["network", "create", name]);
  const fixture = `import {createServer} from 'node:http';createServer((req,res)=>{res.setHeader('content-type','application/json');res.setHeader('x-method',req.method);res.setHeader('x-path',req.url);res.setHeader('x-forwarded',req.headers['x-forwarded-for']??'');if(req.headers.range){res.statusCode=206;res.setHeader('x-range',req.headers.range);}req.resume();req.on('end',()=>res.end('{}'));}).listen(4321,'0.0.0.0');`;
  await run([
    "run",
    "-d",
    "--name",
    name + "-api",
    "--network",
    name,
    "--network-alias",
    "api",
    "--read-only",
    "--cap-drop=ALL",
    apiImage,
    "node",
    "--input-type=module",
    "--eval",
    fixture,
  ]);
  await run([
    "run",
    "-d",
    "--name",
    name + "-gateway",
    "--network",
    name,
    "--publish",
    "127.0.0.1::8080",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m,mode=1777",
    gatewayImage,
  ]);
  const published = await run(["port", name + "-gateway", "8080"]);
  base = "http://" + published.stdout.trim();
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(base + "/health/ready")).ok) return;
    } catch {
      /* startup */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Gateway fixture did not become ready.");
}, 30000);
afterAll(async () => {
  if (!gatewayImage) return;
  try {
    await run([
      "rm",
      "-f",
      ...(runtime === "podman" ? ["--time", "1"] : []),
      name + "-gateway",
      name + "-api",
    ]);
  } finally {
    await run(["network", "rm", name]);
  }
}, 45000);

it.runIf(gatewayImage)(
  "forwards versioned operator capabilities and writes through the gateway",
  async () => {
    for (const [method, path] of [
      ["GET", "/operator/v1/capabilities"],
      ["POST", "/operator/v1/provisions"],
      ["PUT", "/operator/v1/environments/fixture/allocation"],
    ]) {
      const response = await fetch(base + path, {
        method,
        ...(method === "GET"
          ? {}
          : { headers: { "content-type": "application/json" }, body: "{}" }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
      expect(response.headers.get("x-path")).toBe(path);
      expect(response.headers.get("x-method")).toBe(method);
    }
  },
);
it.runIf(gatewayImage)(
  "forwards master/download GET, HEAD and Range to the API instead of the panel",
  async () => {
    for (const path of [
      "/masters/fixture/export/master.mp4",
      "/downloads/fixture/rendition?token=fixture",
    ]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await fetch(base + path, {
          method,
          headers: { range: "bytes=0-31" },
        });
        expect(response.status).toBe(206);
        expect(response.headers.get("x-method")).toBe(method);
        expect(response.headers.get("x-path")).toBe(path);
        expect(response.headers.get("x-range")).toBe("bytes=0-31");
      }
    }
  },
);
it.runIf(gatewayImage)(
  "forwards root collector POST and preflight OPTIONS to the API",
  async () => {
    for (const method of ["POST", "OPTIONS"]) {
      const response = await fetch(base + "/", {
        method,
        ...(method === "POST"
          ? { body: "{}", headers: { "content-type": "application/json" } }
          : {}),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-method")).toBe(method);
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
    }
  },
);
it.runIf(gatewayImage)(
  "keeps root GET and HEAD serving the compiled panel",
  async () => {
    for (const method of ["GET", "HEAD"]) {
      const response = await fetch(base + "/", { method });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
    }
  },
);
it.runIf(gatewayImage)(
  "appends the actual incoming peer after caller-supplied forwarded addresses",
  async () => {
    const response = await fetch(base + "/health/ready", {
      headers: { "x-forwarded-for": "198.51.100.254" },
    });
    const chain = response.headers
      .get("x-forwarded")
      ?.split(",")
      .map((v) => v.trim());
    expect(chain?.[0]).toBe("198.51.100.254");
    expect(chain?.length).toBe(2);
    expect(chain?.[1]).not.toBe("198.51.100.254");
  },
);
