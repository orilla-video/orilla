import { afterAll, beforeAll, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { s3 } from "../packages/core/infrastructure/storage.js";
import { serveMedia } from "../apps/api/src/modules/playback/media.js";
import type { Asset } from "../packages/core/types.js";

const app = Fastify();
let base: string;
const fixture = {
  id: "range-fixture",
  tenant_id: "range-fixture",
  generation: 1,
  output_prefix: "fixture",
  output_files: ["master.mp4"],
} as Asset;

beforeAll(async () => {
  vi.spyOn(s3, "send").mockImplementation(async (command) => {
    if (command instanceof HeadObjectCommand) return { ContentLength: 8 };
    throw new Error("Invalid ranges must not read object bytes");
  });
  app.route({
    method: ["GET", "HEAD"],
    url: "/master.mp4",
    handler: (req, reply) =>
      serveMedia(req, reply, fixture, "master.mp4", (file) => file),
  });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(async () => {
  await app.close();
  vi.restoreAllMocks();
});

it("finishes invalid-range GET and HEAD responses over HTTP without serving media bytes", async () => {
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(base + "/master.mp4", {
      method,
      headers: { range: "bytes=8-" },
      signal: AbortSignal.timeout(2000),
    });
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */8");
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  }
});
