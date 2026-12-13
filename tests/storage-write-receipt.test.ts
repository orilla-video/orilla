import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
let directory: string,
  storage: typeof import("../packages/core/infrastructure/storage.js");
const bodies: Buffer[] = [];
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  if (
    request.method !== "PUT" ||
    new URL(request.url ?? "/", "http://fixture.invalid").pathname !==
      "/receipt-fixture/result.mp4"
  ) {
    response.writeHead(400);
    response.end();
    return;
  }
  bodies.push(Buffer.concat(chunks));
  response.setHeader("ETag", '"fixture"');
  response.writeHead(200);
  response.end();
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  vi.stubEnv("S3_ENDPOINT", `http://127.0.0.1:${address.port}`);
  vi.stubEnv("S3_PUBLIC_ENDPOINT", `http://127.0.0.1:${address.port}`);
  vi.stubEnv("S3_ACCESS_KEY", "receipt-fixture");
  vi.stubEnv("S3_SECRET_KEY", "receipt-fixture");
  vi.stubEnv("S3_BUCKET", "receipt-fixture");
  vi.resetModules();
  storage = await import("../packages/core/infrastructure/storage.js");
  directory = await mkdtemp(join(tmpdir(), "orilla-write-receipt-"));
});
afterAll(async () => {
  storage?.s3.destroy();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
  if (directory) await rm(directory, { recursive: true, force: true });
});
it("recognizes an acknowledged PUT using the actual S3 SDK response metadata", async () => {
  const path = join(directory, "result.mp4");
  await writeFile(path, "confirmed bytes");
  expect(await storage.uploadFile("result.mp4", path)).toBe(true);
  expect(bodies).toEqual([Buffer.from("confirmed bytes")]);
});
