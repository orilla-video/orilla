import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { open } from "node:fs/promises";

export async function readMetricsBearerFile(path: string): Promise<string> {
  const handle = await open(path, "r");
  try {
    if ((await handle.stat()).size > 4096) throw Error("Invalid bearer file.");
    const token = (await handle.readFile("utf8")).trim();
    if (!/^[a-f0-9]{64}$/i.test(token))
      throw Error("Invalid metrics bearer configuration.");
    return token;
  } finally {
    await handle.close();
  }
}

export function createPrivateMetricsServer({
  token,
  collect,
  now = Date.now,
  cacheMs = 15000,
  unavailableBody,
}: {
  token: string;
  collect: () => Promise<string>;
  cacheMs?: number;
  unavailableBody: string;
  now?: () => number;
}) {
  if (!Number.isSafeInteger(cacheMs) || cacheMs < 1 || cacheMs > 15000)
    throw Error("Invalid metrics cache interval.");
  if (!/^[a-f0-9]{64}$/i.test(token))
    throw Error("Invalid metrics bearer configuration.");
  const expected = createHash("sha256")
    .update("Bearer " + token)
    .digest();
  let cached: string | undefined,
    cachedAt = 0,
    inflight: Promise<string> | undefined;
  const observe = () => {
    if (cached !== undefined && now() >= cachedAt && now() - cachedAt < cacheMs)
      return Promise.resolve(cached);
    if (inflight) return inflight;
    inflight = Promise.resolve()
      .then(collect)
      .catch(() => unavailableBody)
      .then((body) => {
        cached = body;
        cachedAt = now();
        return cached;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/health" && req.method === "GET") {
      res.end("Exporter listening\n");
      return;
    }
    const supplied = createHash("sha256")
      .update(req.headers.authorization ?? "")
      .digest();
    if (!timingSafeEqual(expected, supplied)) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" });
      res.end("Unauthorized\n");
      return;
    }
    if (req.url !== "/metrics") {
      res.writeHead(404);
      res.end("Not found\n");
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET" });
      res.end("Method not allowed\n");
      return;
    }
    void observe().then((body) => {
      if (res.destroyed) return;
      res.writeHead(200, {
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      });
      res.end(body);
    });
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 15000;
  server.keepAliveTimeout = 1000;
  server.maxConnections = 32;
  return server;
}
