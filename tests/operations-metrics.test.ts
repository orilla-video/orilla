import { afterEach, expect, it } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { videoWorkerQueues } from "../packages/core/infrastructure/queue-names.js";
import type { OperationsSnapshot } from "../packages/core/infrastructure/operations-report.js";
import {
  formatOperationsMetrics,
  createOperationsMetricsServer,
} from "../packages/core/infrastructure/operations-metrics.js";

const token = "a".repeat(64);
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
});
function snapshot(): OperationsSnapshot {
  return {
    version: 1,
    collection_status: "complete",
    observed_at: "2026-10-17T12:00:00Z",
    broker_schema: 45,
    max_wait_seconds: 300,
    broker_instances: { live: "1", quiet: "0", stopped: "2" },
    storage: { collection_status: "unavailable", reason: "OBSERVATION_FAILED" },
    queues: videoWorkerQueues.map((name) => ({
      name,
      registered: true,
      queued: "0",
      ready: "0",
      deferred: "0",
      blocked: "0",
      active: "0",
      failed: "0",
      completed: "0",
      cancelled: "0",
      total: "0",
      expired_active_leases: "0",
      oldest_ready_seconds: null,
      oldest_active_seconds: null,
    })),
    outboxes: [
      "job_outbox",
      "rendition_outbox",
      "track_outbox",
      "master_outbox",
      "legacy_mp4_outbox",
    ].map((name) => ({ name, pending: "0" })),
    deliveries: ["webhooks", "password_recovery", "incident_channels"].map(
      (kind) => ({
        kind,
        outstanding: "0",
        ready_by_schedule: "0",
        scheduled: "0",
        leased: "0",
        expired_leases: "0",
        exhausted: "0",
        terminal_failed: "0",
        oldest_ready_seconds: null,
      }),
    ),
    signals: [],
    worker_progress: { scope: "not_observed" },
  };
}
async function start(
  collect: () => Promise<OperationsSnapshot>,
  now?: () => number,
) {
  const server = createOperationsMetricsServer({ token, collect, now });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
it("exports retained counts as gauges with fixed labels and omits unobserved ages", () => {
  const report = snapshot();
  report.queues[0].ready = "3";
  report.queues[0].failed = "7";
  report.queues[0].oldest_ready_seconds = 0;
  const text = formatOperationsMetrics(report);
  expect(text).toContain("# TYPE orilla_operations_queue_jobs gauge\n");
  expect(text).toContain(
    'orilla_operations_queue_jobs{queue="usage-storage-scan",state="ready"} 3\n',
  );
  expect(text).toContain(
    'orilla_operations_queue_jobs{queue="usage-storage-scan",state="failed"} 7\n',
  );
  expect(text).toContain(
    'orilla_operations_queue_oldest_ready_seconds{queue="usage-storage-scan"} 0\n',
  );
  expect(text).not.toContain(
    'orilla_operations_queue_oldest_ready_seconds{queue="encode"}',
  );
  expect(text).toContain("orilla_operations_collection_success 1\n");
});
it("does not round decimal count text before Prometheus parses it", () => {
  const report = snapshot();
  report.outboxes[0].pending = "9007199254740993";
  expect(formatOperationsMetrics(report)).toContain(
    'orilla_operations_outbox_pending{outbox="job_outbox"} 9007199254740993\n',
  );
});
it("exports unavailable observation without false zero queue counts", () => {
  const text = formatOperationsMetrics({
    version: 1,
    collection_status: "unavailable",
    reason: "ACCESS_DENIED",
  });
  expect(text).toContain("orilla_operations_collection_success 0\n");
  expect(text).toContain('reason="ACCESS_DENIED"');
  expect(text).not.toContain("queue_jobs");
});
it("storage unavailability does not remove valid queue gauges", () => {
  const text = formatOperationsMetrics(snapshot());
  expect(text).toContain("orilla_operations_collection_success 1\n");
  expect(text).toContain("orilla_operations_queue_jobs{");
  expect(text).toContain("orilla_storage_inventory_collection_success 0\n");
});
it.each(["name", "ready"])(
  "rejects unsafe queue %s without partial or reflected output",
  (field) => {
    const report = snapshot();
    Object.assign(report.queues[0], {
      [field]: 'SECRET\nmalicious{job="raw"} 1',
    });
    const text = formatOperationsMetrics(report);
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("queue_jobs");
    expect(text).toContain("orilla_operations_collection_success 0\n");
  },
);
it("rejects incomplete inventory instead of silently omitting required queues", () => {
  const report = snapshot();
  report.queues.pop();
  expect(formatOperationsMetrics(report)).toContain(
    "orilla_operations_collection_success 0\n",
  );
});
it("authenticates before collection and never accepts a query-string credential", async () => {
  let calls = 0;
  const base = await start(async () => {
    calls++;
    return snapshot();
  });
  for (const [path, authorization] of [
    ["/metrics", undefined],
    ["/metrics", "Bearer invalid"],
    [`/metrics?token=${token}`, undefined],
  ]) {
    const response = await fetch(base + path, {
      headers: authorization ? { authorization } : {},
    });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(token);
  }
  expect(calls).toBe(0);
  const response = await fetch(base + "/metrics", {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/plain");
  expect(calls).toBe(1);
});
it("coalesces concurrent scrapes, caches for15seconds, then refreshes", async () => {
  let calls = 0,
    clock = 0;
  const base = await start(
    async () => {
      calls++;
      return snapshot();
    },
    () => clock,
  );
  const scrape = () =>
    fetch(base + "/metrics", {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.text());
  await Promise.all(Array.from({ length: 5 }, scrape));
  expect(calls).toBe(1);
  clock = 14999;
  await scrape();
  expect(calls).toBe(1);
  clock = 15000;
  await scrape();
  expect(calls).toBe(2);
});
it("replaces a cached successful observation with safe unavailable output after failure", async () => {
  let clock = 0;
  const base = await start(
    async () => {
      if (clock) throw Error("SECRET database URL");
      return snapshot();
    },
    () => clock,
  );
  const scrape = () =>
    fetch(base + "/metrics", {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.text());
  expect(await scrape()).toContain("orilla_operations_collection_success 1\n");
  clock = 15000;
  const text = await scrape();
  expect(text).toContain("orilla_operations_collection_success 0\n");
  expect(text).not.toContain("SECRET");
  expect(text).not.toContain("queue_jobs");
});
it("health only indicates a listening exporter and does not collect data", async () => {
  let calls = 0;
  const base = await start(async () => {
    calls++;
    return snapshot();
  });
  expect((await fetch(base + "/health")).status).toBe(200);
  expect(calls).toBe(0);
});
it("rejects weak bearer configuration before listening", () => {
  expect(() =>
    createOperationsMetricsServer({
      token: "",
      collect: async () => snapshot(),
    }),
  ).toThrow();
});

it("preserves readiness when database collection fails and gates both behind authentication", async () => {
  let readinessCalls = 0;
  const options = {
    token,
    collect: async () => {
      throw Error("SECRET database details");
    },
    collectReadiness: async () => {
      readinessCalls++;
      return "orilla_api_readiness_success 1\n";
    },
  };
  const server = createOperationsMetricsServer(options);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await fetch(base + "/health");
  expect((await fetch(base + "/metrics")).status).toBe(401);
  expect(readinessCalls).toBe(0);
  const body = await fetch(base + "/metrics", {
    headers: { authorization: `Bearer ${token}` },
  }).then((r) => r.text());
  expect(body).toContain("orilla_operations_collection_success 0\n");
  expect(body).toContain("orilla_api_readiness_success 1\n");
  expect(body).not.toContain("SECRET");
  expect(readinessCalls).toBe(1);
});

it("omits an unobserved readiness result without losing the database snapshot", async () => {
  const options = {
    token,
    collect: async () => snapshot(),
    collectReadiness: async () => {
      throw Error("SECRET URL");
    },
  };
  const server = createOperationsMetricsServer(options);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const body = await fetch(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/metrics`,
    { headers: { authorization: `Bearer ${token}` } },
  ).then((r) => r.text());
  expect(body).toContain("orilla_operations_collection_success 1\n");
  expect(body).not.toContain("orilla_api_readiness_success");
  expect(body).not.toContain("SECRET");
});
