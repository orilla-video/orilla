import { it, expect } from "vitest";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { createHash } from "node:crypto";

async function fixture(
  source: () => Readable,
  expectedBytes: number,
  status = 200,
  failRecord = false,
) {
  const { meterDelivery } = await import(
    "../packages/core/usage/delivery-meter.js"
  );
  type Observation = Parameters<Parameters<typeof meterDelivery>[3]>[0];
  const observations: Observation[] = [];
  let resolveMeter!: (value: ReturnType<typeof meterDelivery>) => void;
  const ready = new Promise<ReturnType<typeof meterDelivery>>((r) => {
    resolveMeter = r;
  });
  const server = createServer((_req, response) => {
    response.writeHead(status, {
      "content-length": expectedBytes,
      "content-type": "application/octet-stream",
      ...(status === 206 ? { "content-range": "bytes 10-26/100" } : {}),
    });
    const meter = meterDelivery(
      response,
      source(),
      expectedBytes,
      async (observation) => {
        observations.push(observation);
        if (failRecord) throw new Error("controlled recorder failure");
      },
    );
    resolveMeter(meter);
    meter.body.on("error", () => response.destroy());
    meter.body.pipe(response);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    observations,
    settled: async () => (await ready).settled,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

it("confirms only actual body bytes after a successful HTTP response and preserves its bytes", async () => {
  const bytes = Buffer.alloc(8192, 37);
  const server = await fixture(() => Readable.from([bytes]), bytes.length);
  try {
    const response = await fetch(server.url);
    expect(response.headers.get("content-length")).toBe(String(bytes.length));
    const received = Buffer.from(await response.arrayBuffer());
    expect(createHash("sha256").update(received).digest("hex")).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    expect(await server.settled()).toBe("recorded");
    expect(server.observations).toEqual([
      {
        outcome: "complete",
        expectedBytes: bytes.length,
        observedBytes: bytes.length,
        confirmedBytes: bytes.length,
        reason: null,
      },
    ]);
  } finally {
    await server.close();
  }
});

it("confirms the 206 response length rather than the full object size", async () => {
  const bytes = Buffer.alloc(17, 3);
  const server = await fixture(() => Readable.from([bytes]), bytes.length, 206);
  try {
    const response = await fetch(server.url);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 10-26/100");
    expect((await response.arrayBuffer()).byteLength).toBe(17);
    await server.settled();
    expect(server.observations[0].confirmedBytes).toBe(17);
  } finally {
    await server.close();
  }
});

it("keeps confirmed bytes unknown and cancels the source when the client closes early", async () => {
  let destroyed = false;
  const source = Readable.from(
    (async function* () {
      for (let i = 0; i < 128; i++) {
        yield Buffer.alloc(16384, 1);
        await pause(3);
      }
    })(),
  );
  source.on("close", () => {
    destroyed = true;
  });
  const server = await fixture(() => source, 128 * 16384);
  try {
    const abort = new AbortController();
    const response = await fetch(server.url, { signal: abort.signal });
    await response.body!.getReader().read();
    abort.abort();
    await server.settled();
    expect(server.observations).toHaveLength(1);
    expect(server.observations[0]).toMatchObject({
      outcome: "incomplete",
      confirmedBytes: null,
      reason: "client_close",
    });
    expect(server.observations[0].observedBytes).toBeGreaterThan(0);
    expect(server.observations[0].observedBytes).toBeLessThan(128 * 16384);
    await pause(10);
    expect(destroyed).toBe(true);
  } finally {
    await server.close();
  }
});

it("does not confirm a short origin body from its declared Content-Length", async () => {
  const server = await fixture(() => Readable.from([Buffer.alloc(10)]), 100);
  try {
    const response = await fetch(server.url, {
      signal: AbortSignal.timeout(500),
    });
    await response.arrayBuffer().catch(() => {});
    await server.settled();
    expect(server.observations).toEqual([
      {
        outcome: "incomplete",
        expectedBytes: 100,
        observedBytes: 10,
        confirmedBytes: null,
        reason: "length_mismatch",
      },
    ]);
  } finally {
    await server.close();
  }
});

it("records an origin error once without emitting a complete body", async () => {
  const source = Readable.from(
    (async function* () {
      yield Buffer.alloc(10);
      await pause(5);
      throw new Error("controlled source error");
    })(),
  );
  const server = await fixture(() => source, 100);
  try {
    await fetch(server.url)
      .then((r) => r.arrayBuffer())
      .catch(() => {});
    await server.settled();
    expect(server.observations).toHaveLength(1);
    expect(server.observations[0]).toMatchObject({
      outcome: "incomplete",
      confirmedBytes: null,
      reason: "source_error",
    });
  } finally {
    await server.close();
  }
});

it("preserves a successful body but reports pending when the completion recorder fails", async () => {
  const server = await fixture(
    () => Readable.from([Buffer.alloc(32)]),
    32,
    200,
    true,
  );
  try {
    expect((await (await fetch(server.url)).arrayBuffer()).byteLength).toBe(32);
    expect(await server.settled()).toBe("pending");
    expect(server.observations).toHaveLength(1);
  } finally {
    await server.close();
  }
});

it("preserves backpressure instead of draining an unread large response into memory", async () => {
  const chunk = Buffer.alloc(65536, 11),
    total = chunk.length * 1024;
  let produced = 0;
  const source = Readable.from(
    (function* () {
      for (let i = 0; i < 1024; i++) {
        produced += chunk.length;
        yield chunk;
      }
    })(),
  );
  const server = await fixture(() => source, total);
  try {
    const abort = new AbortController();
    const response = await fetch(server.url, { signal: abort.signal });
    await response.body!.getReader().read();
    await pause(100);
    expect(produced).toBeGreaterThan(0);
    expect(produced).toBeLessThan(total);
    abort.abort();
    await server.settled();
    expect(server.observations).toHaveLength(1);
    expect(server.observations[0].confirmedBytes).toBeNull();
  } finally {
    await server.close();
  }
});

it("does not confirm bytes of an HTTP error response", async () => {
  const server = await fixture(
    () => Readable.from([Buffer.alloc(32)]),
    32,
    503,
  );
  try {
    const response = await fetch(server.url);
    expect(response.status).toBe(503);
    expect((await response.arrayBuffer()).byteLength).toBe(32);
    await server.settled();
    expect(server.observations).toHaveLength(1);
    expect(server.observations[0]).toMatchObject({
      outcome: "incomplete",
      confirmedBytes: null,
      reason: "response_status",
    });
  } finally {
    await server.close();
  }
});
