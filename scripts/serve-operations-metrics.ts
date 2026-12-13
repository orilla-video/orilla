import { readMetricsBearerFile } from "../packages/core/infrastructure/private-metrics-server.js";
import pg from "pg";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { createOperationsMetricsServer } from "../packages/core/infrastructure/operations-metrics.js";
import { collectOperationsMetrics } from "../packages/core/infrastructure/operations-collector.js";
import { createApiReadinessMetrics } from "../packages/core/infrastructure/api-readiness-metrics.js";

async function start() {
  const host = process.env.OPERATIONS_METRICS_HOST ?? "127.0.0.1";
  const port = Number(process.env.OPERATIONS_METRICS_PORT ?? "9464");
  if (!isIP(host) || !Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid metrics listener.");
  const tokenFile = process.env.OPERATIONS_METRICS_TOKEN_FILE;
  if (!tokenFile) throw Error("Metrics bearer file required.");
  const token = await readMetricsBearerFile(tokenFile);
  const readinessUrl = process.env.OPERATIONS_API_READINESS_URL;
  const collectReadiness = readinessUrl
    ? createApiReadinessMetrics(readinessUrl)
    : undefined;
  const { config } = await import("../packages/core/infrastructure/config.js");
  const databaseUrl = process.env.OPERATIONS_DATABASE_URL_FILE
    ? (await readFile(process.env.OPERATIONS_DATABASE_URL_FILE, "utf8")).trim()
    : config.databaseUrl;
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 1,
    connectionTimeoutMillis: 3000,
    query_timeout: 2500,
  });
  pool.on("error", () => {});
  const server = createOperationsMetricsServer({
    token,
    collect: () => collectOperationsMetrics(pool),
    collectReadiness,
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => {
      void pool.end().catch(() => {});
    });
    server.closeIdleConnections();
  };
  server.on("error", () => {
    console.error("Operations metrics listener unavailable.");
    process.exitCode = 1;
    stop();
  });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  server.listen(port, host, () =>
    console.log("Operations metrics exporter listening."),
  );
}
start().catch(() => {
  console.error(
    "Operations metrics could not start; check private configuration.",
  );
  process.exitCode = 1;
});
