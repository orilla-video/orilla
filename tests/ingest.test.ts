import { beforeAll, afterAll, it, expect } from "vitest";
import {
  createServer,
  request as httpRequest,
  type RequestOptions,
} from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createSourceDownloader,
  downloadSource,
  validateSourceUrl,
} from "../packages/media/processing/ingest.js";
let dir: string, port: number;
const hits: string[] = [];
const server = createServer((req, res) => {
  hits.push(req.url!);
  if (req.url?.startsWith("/range")) {
    const bad = req.url === "/range-bad",
      ignored = req.url === "/range-ignored";
    res.writeHead(
      ignored ? 200 : 206,
      ignored ? {} : { "Content-Range": bad ? "bytes 0-3/10" : "bytes 2-5/10" },
    );
    res.end("cdef");
  } else if (req.url === "/redirect") {
    res.writeHead(302, { Location: "/video" });
    res.end();
  } else if (req.url === "/private") {
    res.writeHead(302, {
      Location: "http://169.254.169.254/latest/meta-data/",
    });
    res.end();
  } else if (req.url === "/rebind") {
    res.writeHead(302, { Location: "http://private.example/video" });
    res.end();
  } else if (req.url === "/loop") {
    res.writeHead(302, { Location: "/loop" });
    res.end();
  } else if (req.url === "/large") {
    res.writeHead(200, { "Content-Length": "1000" });
    res.end();
  } else if (req.url === "/chunked") {
    res.writeHead(200);
    res.write("abcd");
    res.end("efgh");
  } else if (req.url === "/missing") {
    res.writeHead(404);
    res.end();
  } else if (req.url === "/retry") {
    res.writeHead(503);
    res.end();
  } else if (req.url === "/empty") res.end();
  else if (req.url === "/slow") {
    res.writeHead(200);
    res.write("first");
  } else if (req.url === "/truncated") {
    res.writeHead(200, { "Content-Length": "100" });
    res.end("short");
  } else res.end("video bytes");
});
const targets: string[] = [];
const ingest = createSourceDownloader({
  resolve: async (host) => [
    {
      address: host === "private.example" ? "10.0.0.1" : "93.184.216.34",
      family: 4,
    },
  ],
  open: (url, options, callback) => {
    // Verify the actual pin produced by production policy, then route the socket to our fixture only.
    (options.lookup as Function)(
      "unused",
      {},
      (_err: unknown, address: string) => targets.push(address),
    );
    return httpRequest(
      new URL(url.pathname + url.search, `http://127.0.0.1:${port}`),
      { ...options, lookup: undefined } as RequestOptions,
      callback,
    );
  },
});
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ingest-test-"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});
it("rejects local, numeric, mapped, credential and non-HTTP sources before connecting", async () => {
  for (const url of [
    "file:///etc/passwd",
    "ftp://example.com/v.mp4",
    "http://localhost/v",
    "http://foo.localhost/v",
    "http://127.1/v",
    "http://2130706433/v",
    "http://0x7f000001/v",
    "http://[::ffff:127.0.0.1]/v",
    "http://[::1]/v",
    "http://[2001:2::1]/v",
    "http://[3fff::1]/v",
    "http://user:pass@example.com/v",
    "https://example.com/v#secret",
  ])
    expect(() => validateSourceUrl(url), url).toThrow();
  await expect(
    downloadSource("http://127.0.0.1/video", join(dir, "blocked")),
  ).rejects.toMatchObject({ code: "SOURCE_ADDRESS_BLOCKED" });
});
it("streams bytes, follows relative redirects and pins DNS independently for every hop", async () => {
  targets.length = 0;
  const path = join(dir, "video");
  expect(await ingest("http://public.example/redirect", path)).toBe(11);
  expect(await readFile(path, "utf8")).toBe("video bytes");
  expect(targets).toEqual(["93.184.216.34", "93.184.216.34"]);
});
it("blocks private redirects, DNS rebinding/mixed resolution and redirect loops", async () => {
  for (const name of ["private", "rebind"])
    await expect(
      ingest(`http://public.example/${name}`, join(dir, name)),
    ).rejects.toMatchObject({ code: "SOURCE_ADDRESS_BLOCKED" });
  await expect(
    ingest("http://public.example/loop", join(dir, "loop")),
  ).rejects.toMatchObject({ code: "SOURCE_REDIRECT_LIMIT" });
  const mixed = createSourceDownloader({
    resolve: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "192.168.1.1", family: 4 },
    ],
    open: () => {
      throw new Error("Must not connect");
    },
  });
  await expect(
    mixed("http://public.example/video", join(dir, "mixed")),
  ).rejects.toMatchObject({ code: "SOURCE_ADDRESS_BLOCKED" });
});
it("bounds declared and streamed bytes and removes partial downloads", async () => {
  for (const name of ["large", "chunked"]) {
    const path = join(dir, name);
    await expect(
      ingest(`http://public.example/${name}`, path, { maxBytes: 5 }),
    ).rejects.toMatchObject({ code: "SOURCE_TOO_LARGE" });
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  }
});
it("classifies terminal versus retryable HTTP failures and rejects empty/truncated files", async () => {
  for (const [name, code, permanent] of [
    ["missing", "SOURCE_HTTP_ERROR", true],
    ["retry", "SOURCE_HTTP_ERROR", false],
    ["empty", "SOURCE_EMPTY", true],
    ["truncated", "SOURCE_DOWNLOAD_FAILED", false],
  ] as const)
    await expect(
      ingest(`http://public.example/${name}`, join(dir, name), { idleMs: 100 }),
    ).rejects.toMatchObject({ code, permanent });
});
it("cancels downloads and bounds a stalled body or DNS resolution", async () => {
  const controller = new AbortController();
  const pending = ingest("http://public.example/slow", join(dir, "cancel"), {
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(new Error("cancelled")), 40);
  await expect(pending).rejects.toThrow("cancelled");
  await expect(
    ingest("http://public.example/slow", join(dir, "timeout"), {
      timeoutMs: 60,
    }),
  ).rejects.toMatchObject({ code: "SOURCE_TIMEOUT" });
  const stalled = createSourceDownloader({
    resolve: () => new Promise(() => {}),
    open: () => {
      throw new Error("Must not connect");
    },
  });
  await expect(
    stalled("http://public.example/video", join(dir, "dns"), { timeoutMs: 40 }),
  ).rejects.toMatchObject({ code: "SOURCE_TIMEOUT" });
});
it("returns the final resolved URL and only accepts exact requested byte ranges", async () => {
  let resolved = "";
  const path = join(dir, "range-valid");
  expect(
    await ingest("http://public.example/range", path, {
      byteRange: { offset: 2, length: 4 },
      onResolvedUrl: (url: string) => (resolved = url),
    } as any),
  ).toBe(4);
  expect(await readFile(path, "utf8")).toBe("cdef");
  expect(resolved).toBe("http://public.example/range");
  for (const name of ["range-ignored", "range-bad"])
    await expect(
      ingest(`http://public.example/${name}`, join(dir, name), {
        byteRange: { offset: 2, length: 4 },
      } as any),
    ).rejects.toMatchObject({ code: "SOURCE_RANGE_INVALID" });
  await expect(
    ingest("http://public.example/retry", join(dir, "range-retry"), {
      byteRange: { offset: 2, length: 4 },
    }),
  ).rejects.toMatchObject({ code: "SOURCE_HTTP_ERROR", permanent: false });
  let final = "";
  await ingest("http://public.example/redirect", join(dir, "metadata"), {
    onResolvedUrl: (url: string) => (final = url),
  } as any);
  expect(final).toBe("http://public.example/video");
});
