import { afterEach, expect, it, vi } from "vitest";
import { createServer, type Server, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { createApiReadinessMetrics } from "../packages/core/infrastructure/api-readiness-metrics.js";

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
async function endpoint(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/health/ready`;
}
it.each([
  "SECRET",
  "file:///health/ready",
  "ftp://example.org/health/ready",
  "http://user:SECRET@example.org/health/ready",
  "http://example.org/health/live",
  "http://example.org/health/ready?token=SECRET",
  "http://example.org/health/ready#SECRET",
])("rejects unsafe configuration with a fixed error (%s)", (url) => {
  expect(() => createApiReadinessMetrics(url)).toThrow(
    "Invalid API readiness observation configuration.",
  );
});
it("observes only a successful JSON readiness response and emits no target labels", async () => {
  const url = await endpoint((req, res) => {
    expect(req.method).toBe("GET");
    expect(req.url).toBe("/health/ready");
    expect(req.headers.authorization).toBeUndefined();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end('{"status":"ok"}');
  });
  const before = Date.now() / 1000;
  const text = await createApiReadinessMetrics(url)();
  expect(text).toContain("orilla_api_readiness_success 1\n");
  const timestamp = Number(
    text.match(/^orilla_api_readiness_observed_timestamp_seconds (.+)$/m)?.[1],
  );
  expect(timestamp).toBeGreaterThanOrEqual(before);
  expect(timestamp).toBeLessThanOrEqual(Date.now() / 1000);
  expect(text).not.toContain(url);
  expect(text).not.toContain("{");
});
it.each([
  [503, "application/json", '{"status":"unavailable","details":"SECRET"}'],
  [201, "application/json", '{"status":"ok"}'],
  [200, "text/html", '{"status":"ok"}'],
  [200, "application/json", '{"status":"unavailable"}'],
  [200, "application/json", '{"status":true}'],
  [200, "application/json", "null"],
  [200, "application/json", "SECRET malformed"],
  [
    200,
    "application/json",
    '{"status":"ok","padding":"' + "x".repeat(1024) + '"}',
  ],
] as const)(
  "reports unavailable for status %s and invalid/non-ready payload",
  async (status, type, body) => {
    const url = await endpoint((_req, res) => {
      res.writeHead(status, { "Content-Type": type });
      res.end(body);
    });
    const text = await createApiReadinessMetrics(url)();
    expect(text).toContain("orilla_api_readiness_success 0\n");
    expect(text).toMatch(
      /^orilla_api_readiness_observed_timestamp_seconds \d/m,
    );
    expect(text).not.toContain("SECRET");
  },
);
it("rejects invalid UTF-8 even if replacement decoding could preserve status", async () => {
  const url = await endpoint((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      Buffer.concat([
        Buffer.from('{"status":"ok","bad":"'),
        Buffer.from([255]),
        Buffer.from('"}'),
      ]),
    );
  });
  expect(await createApiReadinessMetrics(url)()).toContain(
    "orilla_api_readiness_success 0\n",
  );
});
it("does not follow redirects", async () => {
  let followed = 0;
  const target = await endpoint((_req, res) => {
    followed++;
    res.end();
  });
  const url = await endpoint((_req, res) => {
    res.writeHead(302, { Location: target });
    res.end();
  });
  expect(await createApiReadinessMetrics(url)()).toContain(
    "orilla_api_readiness_success 0\n",
  );
  expect(followed).toBe(0);
});
it.each([false, true])(
  "bounds a stalled response, including body=%s, and recovers",
  async (bodyStall) => {
    let healthy = false;
    const url = await endpoint((_req, res) => {
      if (healthy) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"status":"ok"}');
      } else if (bodyStall) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"status":');
      }
    });
    const observe = createApiReadinessMetrics(url, { timeoutMs: 120 });
    const started = Date.now();
    expect(await observe()).toContain("orilla_api_readiness_success 0\n");
    expect(Date.now() - started).toBeLessThan(1200);
    healthy = true;
    expect(await observe()).toContain("orilla_api_readiness_success 1\n");
  },
);
it("coalesces concurrent observations into one request", async () => {
  let requests = 0;
  const url = await endpoint((_req, res) => {
    requests++;
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"status":"ok"}');
    }, 30);
  });
  const observe = createApiReadinessMetrics(url);
  const texts = await Promise.all(Array.from({ length: 10 }, () => observe()));
  expect(requests).toBe(1);
  expect(
    texts.every((text) => text.includes("orilla_api_readiness_success 1\n")),
  ).toBe(true);
});

it.each(["headers", "body"])(
  "enforces the deadline even if pending %s ignore the abort signal",
  async (stage) => {
    const observe = createApiReadinessMetrics("http://127.0.0.1/health/ready", {
      timeoutMs: 50,
    });
    const pending = new Promise<Response>(() => {});
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(() =>
        stage === "headers"
          ? pending
          : Promise.resolve(
              new Response(stream, {
                headers: { "Content-Type": "application/json" },
              }),
            ),
      )
      .mockResolvedValueOnce(Response.json({ status: "ok" }));
    try {
      const start = Date.now();
      expect(await observe()).toContain("orilla_api_readiness_success 0\n");
      expect(Date.now() - start).toBeLessThan(1200);
      expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
      if (stage === "body") expect(cancelled).toBe(true);
      expect(await observe()).toContain("orilla_api_readiness_success 1\n");
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      request.mockRestore();
    }
  },
  2000,
);
