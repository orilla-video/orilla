import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

let cleanup: typeof import("../packages/core/assets/track-uploads.js");
let storage: typeof import("../packages/core/infrastructure/storage.js");
let database: typeof import("../packages/core/infrastructure/db.js");
let failing = "",
  failures = 0;
const server = createServer((request, response) => {
  const url = new URL(request.url!, "http://fixture.invalid");
  const stage =
    request.method === "DELETE"
      ? "abort"
      : url.searchParams.has("uploadId")
        ? "parts"
        : "list";
  if (stage === failing) {
    failures++;
    response.writeHead(503, { "retry-after": "10" });
    response.end();
    return;
  }
  if (stage === "abort") {
    response.writeHead(204);
    response.end();
    return;
  }
  response.setHeader("content-type", "application/xml");
  response.end(
    stage === "parts"
      ? "<ListPartsResult><IsTruncated>false</IsTruncated></ListPartsResult>"
      : "<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>",
  );
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("S3_ENDPOINT", endpoint);
  vi.stubEnv("S3_PUBLIC_ENDPOINT", endpoint);
  vi.stubEnv("S3_ACCESS_KEY", "owned-multipart");
  vi.stubEnv("S3_SECRET_KEY", "owned-multipart");
  vi.stubEnv("S3_BUCKET", "owned-multipart");
  vi.resetModules();
  cleanup = await import("../packages/core/assets/track-uploads.js");
  storage = await import("../packages/core/infrastructure/storage.js");
  database = await import("../packages/core/infrastructure/db.js");
});
beforeEach(() => {
  failing = "";
  failures = 0;
});
afterAll(async () => {
  storage?.s3.destroy();
  storage?.s3Observation.destroy();
  storage?.s3Cleanup.destroy();
  await database?.pool.end();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
});
it.each(["list", "abort", "parts"])(
  "does not spend multipart %s cancellation in SDK retry backoff",
  async (stage) => {
    failing = stage;
    const running = cleanup
      .abortUploadMultipart(
        {
          object_key: "owned/source",
          s3_id: stage === "list" ? null : "owned-upload",
        },
        AbortSignal.timeout(100),
      )
      .then(
        () => ({ ok: true, error: null }),
        (error) => ({ ok: false, error }),
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        running,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 800);
        }),
      ]);
      expect(result?.ok).toBe(false);
      expect(failures).toBe(1);
    } finally {
      clearTimeout(timer);
      failing = "";
      await running;
    }
  },
);
