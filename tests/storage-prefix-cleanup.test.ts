import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

let storage: typeof import("../packages/core/infrastructure/storage.js");
const prefix = "owned/asset/";
const objects = new Set<string>();
let mode = "normal",
  requests = 0,
  deletes = 0;
let cancellation: AbortController | undefined;
const held: ServerResponse[] = [];
const xml = (key: string) =>
  `<Contents><Key>${key}</Key><Size>1</Size></Contents>`;
const server = createServer(async (request, response) => {
  requests++;
  const url = new URL(request.url!, "http://fixture.invalid");
  if (requests > 110) {
    response.writeHead(400);
    response.end(
      "<Error><Code>FixtureLimit</Code><Message>Owned fixture cap</Message></Error>",
    );
    return;
  }
  if (request.method === "GET" && url.searchParams.get("list-type") === "2") {
    if (mode === "retryable") {
      response.writeHead(503, { "retry-after": "10" });
      response.end();
      return;
    }
    if (mode === "stall-list") {
      held.push(response);
      cancellation?.abort();
      return;
    }
    if (mode === "reappear") objects.add(prefix + "late");
    const wanted = url.searchParams.get("prefix") ?? "";
    const all = [...objects].filter((key) => key.startsWith(wanted));
    let body =
      `<IsTruncated>${all.length > 2}</IsTruncated>` +
      all.slice(0, 2).map(xml).join("");
    if (mode === "empty-truncated") body = "<IsTruncated>true</IsTruncated>";
    if (mode === "empty-incomplete") body = "";
    if (mode === "empty-counted")
      body = "<IsTruncated>false</IsTruncated><KeyCount>1</KeyCount>";
    if (mode === "empty-grouped")
      body =
        "<IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>owned/asset/hidden/</Prefix></CommonPrefixes>";
    if (mode === "missing-key")
      body =
        "<IsTruncated>false</IsTruncated><Contents><Size>1</Size></Contents>";
    if (mode === "foreign-key")
      body =
        "<IsTruncated>false</IsTruncated>" +
        xml(prefix + "target") +
        xml(prefix.slice(0, -1) + "-neighbor/keep");
    response.setHeader("content-type", "application/xml");
    response.end(
      `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${body}</ListBucketResult>`,
    );
    return;
  }
  if (request.method === "POST" && url.searchParams.has("delete")) {
    deletes++;
    let body = "";
    for await (const chunk of request) body += chunk;
    if (mode === "stall-delete") {
      held.push(response);
      cancellation?.abort();
      return;
    }
    response.setHeader("content-type", "application/xml");
    if (mode === "delete-error") {
      response.end(
        "<DeleteResult><Error><Key>owned/asset/target</Key><Code>AccessDenied</Code></Error></DeleteResult>",
      );
      return;
    }
    const keys = [...body.matchAll(/<Key>(.*?)<\/Key>/g)].map(
      (match) => match[1],
    );
    for (const key of keys) objects.delete(key);
    response.end(
      `<DeleteResult>${keys.map((key) => `<Deleted><Key>${key}</Key></Deleted>`).join("")}</DeleteResult>`,
    );
    return;
  }
  response.writeHead(400);
  response.end();
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("S3_ENDPOINT", endpoint);
  vi.stubEnv("S3_PUBLIC_ENDPOINT", endpoint);
  vi.stubEnv("S3_ACCESS_KEY", "owned-prefix");
  vi.stubEnv("S3_SECRET_KEY", "owned-prefix");
  vi.stubEnv("S3_BUCKET", "owned-prefix");
  vi.resetModules();
  storage = await import("../packages/core/infrastructure/storage.js");
});
beforeEach(() => {
  mode = "normal";
  requests = deletes = 0;
  cancellation = undefined;
  objects.clear();
});
function releaseHeld() {
  for (const response of held.splice(0))
    if (!response.destroyed) {
      response.writeHead(400);
      response.end("<Error><Code>OwnedRelease</Code></Error>");
    }
}
afterEach(() => {
  releaseHeld();
  vi.restoreAllMocks();
});
afterAll(async () => {
  releaseHeld();
  storage?.s3.destroy();
  storage?.s3Observation.destroy();
  storage?.s3Cleanup?.destroy();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
});

it("restarts from the first page while deleting and preserves a prefix neighbor", async () => {
  for (const key of [
    prefix + "a",
    prefix + "b",
    prefix + "c",
    prefix.slice(0, -1) + "-neighbor/keep",
  ])
    objects.add(key);
  await storage.deletePrefix(prefix);
  expect([...objects]).toEqual(["owned/asset-neighbor/keep"]);
});
it("keeps deletion failed when the service reports an object-level error", async () => {
  objects.add(prefix + "target");
  mode = "delete-error";
  await expect(storage.deletePrefix(prefix)).rejects.toThrow(
    "Object cleanup failed",
  );
  expect(objects.has(prefix + "target")).toBe(true);
});
it.each([
  "empty-truncated",
  "empty-incomplete",
  "empty-counted",
  "empty-grouped",
])("does not certify cleanup from an %s listing", async (responseMode) => {
  objects.add(prefix + "target");
  mode = responseMode;
  await expect(storage.deletePrefix(prefix)).rejects.toThrow(
    "Incomplete prefix cleanup observation",
  );
  expect(objects.has(prefix + "target")).toBe(true);
  expect(deletes).toBe(0);
});
it.each(["missing-key", "foreign-key"])(
  "rejects an entire %s page before any deletion",
  async (responseMode) => {
    objects.add(prefix + "target");
    objects.add("owned/asset-neighbor/keep");
    mode = responseMode;
    await expect(storage.deletePrefix(prefix)).rejects.toThrow(
      "Invalid prefix cleanup scope",
    );
    expect(objects).toEqual(
      new Set([prefix + "target", "owned/asset-neighbor/keep"]),
    );
    expect(deletes).toBe(0);
  },
);
it("rejects an empty prefix without deleting the bucket's contents", async () => {
  objects.add("owned/asset-neighbor/keep");
  await expect(storage.deletePrefix("")).rejects.toThrow(
    "Invalid cleanup prefix",
  );
  expect(objects.has("owned/asset-neighbor/keep")).toBe(true);
  expect(requests).toBe(0);
});
it("stops a non-progressing prefix within its request budget", async () => {
  mode = "reappear";
  await expect(storage.deletePrefix(prefix)).rejects.toThrow(
    "Prefix cleanup request budget exhausted",
  );
  expect(requests).toBeLessThanOrEqual(100);
  expect(deletes).toBeGreaterThan(0);
});
it("makes bounded progress over a large prefix and finishes on the next attempt", async () => {
  for (let i = 0; i < 101; i++)
    objects.add(prefix + String(i).padStart(3, "0"));
  objects.add("owned/asset-neighbor/keep");
  await expect(storage.deletePrefix(prefix)).rejects.toThrow(
    "Prefix cleanup request budget exhausted",
  );
  expect(objects).toEqual(
    new Set([prefix + "100", "owned/asset-neighbor/keep"]),
  );
  requests = 0;
  await storage.deletePrefix(prefix);
  expect([...objects]).toEqual(["owned/asset-neighbor/keep"]);
});
it.each(["stall-list", "stall-delete"])(
  "cancels an actual SDK %s request without reporting cleanup success",
  async (responseMode) => {
    mode = responseMode;
    objects.add(prefix + "target");
    cancellation = new AbortController();
    const running = storage.deletePrefix(prefix, cancellation.signal).then(
      () => ({ ok: true, error: null }),
      (error) => ({ ok: false, error }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        running,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 800);
        }),
      ]);
      expect(outcome?.ok).toBe(false);
      expect(outcome?.error?.name).toBe("AbortError");
      expect(objects.has(prefix + "target")).toBe(true);
    } finally {
      clearTimeout(timer);
      releaseHeld();
      await running;
    }
  },
);
it("does not start storage work with an already cancelled caller signal", async () => {
  objects.add(prefix + "target");
  const controller = new AbortController();
  controller.abort();
  await expect(
    storage.deletePrefix(prefix, controller.signal),
  ).rejects.toThrow();
  expect(objects.has(prefix + "target")).toBe(true);
  expect(requests).toBe(0);
});
it("does not sleep through SDK retry backoff after a retryable service response", async () => {
  mode = "retryable";
  objects.add(prefix + "target");
  const running = storage.deletePrefix(prefix, AbortSignal.timeout(100)).then(
    () => ({ ok: true, error: null }),
    (error) => ({ ok: false, error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      running,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 800);
      }),
    ]);
    expect(outcome?.ok).toBe(false);
    expect(requests).toBe(1);
    expect(objects.has(prefix + "target")).toBe(true);
  } finally {
    clearTimeout(timer);
    mode = "normal";
    await running;
  }
});
