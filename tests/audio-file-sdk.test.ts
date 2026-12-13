import { it, expect } from "vitest";
import { createHash } from "node:crypto";
import { Orilla } from "../packages/sdk/src/index.js";
const partSize = 16 * 1024 ** 2,
  source = new Uint8Array(partSize + 7);
source[0] = 42;
source[partSize] = 43;
const metadata = {
  filename: "es.wav",
  contentType: "audio/wav",
  language_code: "es",
  name: "Español",
};
const idem = "00000000-0000-0000-0000-000000000001";
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
function fixture() {
  const session = {
    assetId: "asset",
    trackId: "track",
    trackType: "audio",
    uploadId: "upload",
    key: "assets/asset/tracks/track/uploads/upload/original",
    s3UploadId: "multipart",
    filename: "es.wav",
    fingerprint: createHash("sha256").update(source).digest("hex"),
    sizeBytes: source.length,
    partSize,
    expiresAt: "2099-01-01T00:00:00.000Z",
    status: "uploading",
  };
  const parts = new Map<number, Uint8Array>(),
    calls: { path: string; method: string; body?: unknown }[] = [];
  const state = {
    session,
    xml: undefined as string | undefined,
    finishXML: undefined as string | undefined,
    stored: false,
    signatureHeaders: undefined as Record<string, string> | undefined,
    onAccepted: undefined as (() => void) | undefined,
  };
  const list = () =>
    `<ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Key>${session.key}</Key><UploadId>multipart</UploadId><IsTruncated>false</IsTruncated>${[...parts].map(([n, b]) => `<Part><PartNumber>${n}</PartNumber><ETag>&quot;tag-${n}&amp;&quot;</ETag><Size>${b.length}</Size></Part>`).join("")}</ListPartsResult>`;
  const transport: typeof fetch = async (input, init = {}) => {
    const url = new URL(input.toString()),
      method = init.method ?? "GET";
    calls.push({ path: url.pathname, method, body: init.body });
    if (url.hostname === "api.example") {
      if (url.pathname.endsWith("/audio-uploads")) {
        const body = JSON.parse(init.body as string);
        expect(body).toMatchObject({
          sizeBytes: source.length,
          fingerprint: createHash("sha256").update(source).digest("hex"),
        });
        expect(new Headers(init.headers).get("idempotency-key")).toBe(idem);
        return json({ data: session }, 201);
      }
      if (url.pathname.endsWith("/complete")) {
        if (state.stored) state.onAccepted?.();
        return state.stored
          ? json({
              data: { assetId: "asset", trackId: "track", status: "completed" },
            })
          : json(
              { error: { type: "UPLOAD_INCOMPLETE", messages: ["missing"] } },
              409,
            );
      }
      if (url.pathname.endsWith("/sign")) {
        const body = JSON.parse(init.body as string);
        return json({
          data: {
            key: session.key,
            url: `https://s3.example/${body.method}/${body.partNumber ?? 0}`,
            headers: state.signatureHeaders,
          },
        });
      }
      return json({ data: session });
    }
    expect(new Headers(init.headers).has("authorization")).toBe(false);
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    if (method === "GET") return new Response(state.xml ?? list());
    if (method === "PUT") {
      const n = Number(url.pathname.split("/").at(-1));
      parts.set(n, new Uint8Array(await new Response(init.body).arrayBuffer()));
      return new Response("", { headers: { etag: `"tag-${n}&"` } });
    }
    if (method === "POST") {
      if (!state.finishXML) {
        for (let n = 1; n <= 2; n++)
          expect(init.body).toContain(
            `<PartNumber>${n}</PartNumber><ETag>&quot;tag-${n}&amp;&quot;</ETag>`,
          );
        state.stored = true;
      }
      return new Response(
        state.finishXML ??
          `<CompleteMultipartUploadResult><Key>${session.key}</Key></CompleteMultipartUploadResult>`,
      );
    }
    throw Error("Unexpected storage request");
  };
  return {
    state,
    parts,
    calls,
    list,
    client: new Orilla({
      baseURL: "https://api.example",
      tokenId: "id",
      tokenSecret: "secret",
      fetch: transport,
    }),
  };
}
// Removing the byte snapshot would send a different file after durable session persistence.
it("snapshots a mutable source, hashes all bytes and transfers both parts in order", async () => {
  const f = fixture(),
    mutable = new Uint8Array(source),
    progress: number[] = [];
  const result = await f.client.trackUploads.uploadAudio(
    "asset",
    mutable,
    metadata,
    {
      idempotencyKey: idem,
      onSession: async () => {
        await Promise.resolve();
        mutable.fill(0);
      },
      onProgress: (n) => {
        progress.push(n);
      },
    },
  );
  expect(result).toEqual({
    assetId: "asset",
    trackId: "track",
    status: "completed",
  });
  expect(Buffer.compare(f.parts.get(1)!, source.subarray(0, partSize))).toBe(0);
  expect(Buffer.compare(f.parts.get(2)!, source.subarray(partSize))).toBe(0);
  expect(progress).toEqual([0, partSize, source.length]);
});
it("resumes only the missing part and heals lost S3 completion without prepare", async () => {
  const f = fixture();
  f.parts.set(1, source.slice(0, partSize));
  await f.client.trackUploads.resumeAudio("upload", new Blob([source]), {
    filename: "es.wav",
  });
  expect(f.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  expect(Buffer.compare(f.parts.get(2)!, source.subarray(partSize))).toBe(0);
  const g = fixture();
  g.state.stored = true;
  await g.client.trackUploads.resumeAudio("upload", source, {
    filename: "es.wav",
  });
  expect(
    g.calls.some(
      (c) => c.path.endsWith("/prepare") || c.path.startsWith("/GET"),
    ),
  ).toBe(false);
});
it("rejects same-size changed source and text sessions even when marked completed", async () => {
  const f = fixture(),
    changed = new Uint8Array(source);
  changed[partSize / 2] = 99;
  f.state.session.status = "completed";
  await expect(
    f.client.trackUploads.resumeAudio("upload", changed, {
      filename: "es.wav",
    }),
  ).rejects.toThrow(/original|match/);
  expect(f.calls).toHaveLength(1);
  const g = fixture();
  g.state.session.trackType = "text";
  await expect(
    g.client.trackUploads.resumeAudio("upload", source, { filename: "es.wav" }),
  ).rejects.toThrow(/audio/);
  expect(g.calls).toHaveLength(1);
});
it("hashes Blob in bounded slices rather than reading it all at once", async () => {
  const f = fixture(),
    blob = new Blob([source]);
  blob.arrayBuffer = async () => {
    throw Error("Whole Blob read");
  };
  await f.client.trackUploads.uploadAudio("asset", blob, metadata, {
    idempotencyKey: idem,
  });
  expect(f.state.stored).toBe(true);
});
it("rejects timeout/UUID/empty or oversized inputs before reservation", async () => {
  const f = fixture();
  for (const options of [
    { idempotencyKey: "invalid" },
    { idempotencyKey: idem, timeoutMs: 0 },
  ])
    await expect(
      f.client.trackUploads.uploadAudio("asset", source, metadata, options),
    ).rejects.toThrow();
  for (const value of [
    new Uint8Array(),
    Object.defineProperty(new Blob(["x"]), "size", {
      value: 5 * 1024 ** 3 + 1,
    }),
  ])
    await expect(
      f.client.trackUploads.uploadAudio("asset", value, metadata, {
        idempotencyKey: idem,
      }),
    ).rejects.toThrow();
  expect(f.calls).toHaveLength(0);
});
it("awaits session persistence and propagates its failure without storage effects", async () => {
  const f = fixture();
  await expect(
    f.client.trackUploads.uploadAudio("asset", source, metadata, {
      idempotencyKey: idem,
      onSession: async () => {
        await Promise.resolve();
        throw Error("Persistence failed");
      },
    }),
  ).rejects.toThrow("Persistence failed");
  expect(f.calls).toHaveLength(1);
  const g = fixture(),
    controller = new AbortController();
  await expect(
    g.client.trackUploads.uploadAudio("asset", source, metadata, {
      idempotencyKey: idem,
      signal: controller.signal,
      onProgress: async () => {
        controller.abort();
      },
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(g.calls).toHaveLength(1);
});
it.each([
  "wrong key",
  "wrong upload",
  "duplicate part",
  "wrong size",
  "truncated",
  "malformed",
  "DTD",
  "oversized",
])("rejects %s ListParts before transferring or finalizing", async (mode) => {
  const f = fixture();
  f.parts.set(1, source.slice(0, partSize));
  let xml = f.list();
  if (mode === "wrong key") xml = xml.replace(f.state.session.key, "other");
  if (mode === "wrong upload") xml = xml.replace(">multipart<", ">other<");
  if (mode === "duplicate part")
    xml = xml.replace(
      "</ListPartsResult>",
      xml.match(/<Part>.*<\/Part>/)![0] + "</ListPartsResult>",
    );
  if (mode === "wrong size")
    xml = xml.replace(`<Size>${partSize}`, `<Size>${partSize - 1}`);
  if (mode === "truncated") xml = xml.replace("false", "true");
  if (mode === "malformed")
    xml = xml.replace("</ListPartsResult>", "<Broken></ListPartsResult>");
  if (mode === "DTD")
    xml = '<!DOCTYPE x [<!ENTITY y SYSTEM "file:///secret">]>' + xml;
  if (mode === "oversized") xml = " ".repeat(1048577);
  f.state.xml = xml;
  await expect(
    f.client.trackUploads.resumeAudio("upload", source, { filename: "es.wav" }),
  ).rejects.toThrow();
  expect(
    f.calls.filter((c) => c.method === "PUT" || c.path === "/POST/0"),
  ).toHaveLength(0);
});
it("rejects HTTP200 S3 error and preserves accepted parts for explicit resume", async () => {
  const f = fixture();
  f.state.finishXML = "<Error><Code>InvalidPart</Code></Error>";
  await expect(
    f.client.trackUploads.uploadAudio("asset", source, metadata, {
      idempotencyKey: idem,
    }),
  ).rejects.toThrow();
  expect(f.calls.filter((c) => c.path.endsWith("/complete"))).toHaveLength(1);
  f.state.finishXML = undefined;
  await f.client.trackUploads.resumeAudio("upload", source, {
    filename: "es.wav",
  });
  expect(f.calls.filter((c) => c.method === "PUT")).toHaveLength(2);
});
it("rejects credential-bearing capabilities without sending secrets to storage", async () => {
  const f = fixture();
  f.state.signatureHeaders = { Authorization: "Basic forbidden" };
  await expect(
    f.client.trackUploads.uploadAudio("asset", source, metadata, {
      idempotencyKey: idem,
    }),
  ).rejects.toThrow(/capability/);
  expect(f.calls.filter((c) => c.path === "/GET/0")).toHaveLength(0);
});

// An abort during final API acknowledgement must not resolve as local success.
it("honors an abort arriving with final API acknowledgement", async () => {
  const f = fixture(),
    controller = new AbortController();
  f.state.onAccepted = () => controller.abort();
  await expect(
    f.client.trackUploads.uploadAudio("asset", source, metadata, {
      idempotencyKey: idem,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
});
