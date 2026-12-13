import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { Orilla } from "../packages/sdk/src/index.js";

const bytes = new TextEncoder().encode(
  "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHola\n",
);
const metadata = {
  filename: "es.vtt",
  contentType: "text/vtt",
  text_type: "subtitles" as const,
  language_code: "es",
  name: "Español",
};
const idem = "00000000-0000-0000-0000-000000000001";
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
const list = (part = "") =>
  `<?xml version="1.0"?><ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Key>assets/asset/text/track/source</Key><UploadId>multipart</UploadId><IsTruncated>false</IsTruncated>${part}</ListPartsResult>`;
const part = `<Part><PartNumber>1</PartNumber><ETag>&quot;accepted&amp;etag&quot;</ETag><Size>${bytes.length}</Size></Part>`;
function fixture() {
  const session = {
    assetId: "asset",
    trackId: "track",
    uploadId: "session",
    key: "assets/asset/text/track/source",
    s3UploadId: "multipart",
    filename: "es.vtt",
    fingerprint: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.length,
    partSize: 16777216,
    expiresAt: "2099-01-01T00:00:00.000Z",
    status: "uploading",
  };
  const calls: { url: URL; init: RequestInit }[] = [];
  let stored = false,
    accepted = false,
    put: Uint8Array | undefined;
  const state = {
    session,
    listXML: list(),
    finishXML:
      "<CompleteMultipartUploadResult><Key>assets/asset/text/track/source</Key><ETag>done</ETag></CompleteMultipartUploadResult>",
    probeError: undefined as { status: number; type: string } | undefined,
    signatureHeaders: undefined as Record<string, string> | undefined,
    signatureURL: undefined as string | undefined,
  };
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    calls.push({ url, init });
    if (url.hostname === "api.example") {
      if (url.pathname.endsWith("/text-uploads"))
        return json({ data: session }, 201);
      if (url.pathname.endsWith("/complete")) {
        if (state.probeError)
          return json(
            {
              error: {
                type: state.probeError.type,
                messages: ["probe failed"],
              },
            },
            state.probeError.status,
          );
        if (!stored && !accepted)
          return json(
            {
              error: {
                type: "UPLOAD_INCOMPLETE",
                messages: ["missing source"],
              },
            },
            409,
          );
        accepted = true;
        return json({
          data: { assetId: "asset", trackId: "track", status: "completed" },
        });
      }
      if (url.pathname.endsWith("/sign")) {
        const body = JSON.parse(init.body as string);
        return json({
          data: {
            url:
              state.signatureURL ??
              `https://objects.example/source?operation=${body.method}`,
            key: session.key,
            headers: state.signatureHeaders,
          },
        });
      }
      return json({ data: session });
    }
    if (init.method === "GET") return new Response(state.listXML);
    if (init.method === "PUT") {
      put = new Uint8Array(init.body as Uint8Array);
      state.listXML = list(part);
      return new Response("", { headers: { etag: '"accepted&etag"' } });
    }
    if (init.method === "POST") {
      if (!state.finishXML.includes("<Error>")) stored = true;
      return new Response(state.finishXML);
    }
    throw new Error("Unexpected request");
  };
  return {
    state,
    calls,
    fetcher,
    client: new Orilla({
      baseURL: "https://api.example",
      tokenId: "admin-id",
      tokenSecret: "admin-secret",
      fetch: fetcher,
    }),
    get put() {
      return put;
    },
    setStored() {
      stored = true;
    },
  };
}

it("uploads a snapshotted file and reports durable session and accepted bytes without sending API credentials to S3", async () => {
  const f = fixture(),
    source = new Uint8Array(bytes),
    progress: number[] = [];
  let uploadId = "";
  const result = await f.client.trackUploads.uploadText(
    "asset",
    source,
    metadata,
    {
      idempotencyKey: idem,
      onSession: (s) => {
        uploadId = s.uploadId;
        source.fill(0);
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
  expect(uploadId).toBe("session");
  expect(f.put).toEqual(bytes);
  expect(progress.at(-1)).toBe(bytes.length);
  const created = f.calls.find((c) =>
    c.url.pathname.endsWith("/text-uploads"),
  )!;
  expect(JSON.parse(created.init.body as string)).toMatchObject({
    sizeBytes: bytes.length,
    fingerprint: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(new Headers(created.init.headers).get("idempotency-key")).toBe(idem);
  for (const c of f.calls.filter((c) => c.url.hostname === "objects.example")) {
    expect(new Headers(c.init.headers).has("authorization")).toBe(false);
    expect(c.init.credentials).toBe("omit");
    expect(c.init.redirect).toBe("error");
  }
  expect(
    f.calls.find(
      (c) => c.url.hostname === "objects.example" && c.init.method === "POST",
    )?.init.body,
  ).toContain("&quot;accepted&amp;etag&quot;");
});
it("resumes a retained part without another PUT and heals completed S3 before preparing multipart", async () => {
  const f = fixture();
  f.state.listXML = list(part);
  await f.client.trackUploads.resumeText("session", new Blob([bytes]), {
    filename: "es.vtt",
  });
  expect(f.put).toBeUndefined();
  const g = fixture();
  g.setStored();
  await g.client.trackUploads.resumeText("session", bytes, {
    filename: "es.vtt",
  });
  expect(
    g.calls.some(
      (c) =>
        c.url.pathname.endsWith("/prepare") ||
        c.url.hostname === "objects.example",
    ),
  ).toBe(false);
});
it("verifies even completed sessions and rejects invalid source bounds before reservation", async () => {
  const f = fixture();
  f.state.session.status = "completed";
  const wrong = new Uint8Array(bytes);
  wrong[wrong.length - 1] = 0;
  await expect(
    f.client.trackUploads.resumeText("session", wrong, { filename: "es.vtt" }),
  ).rejects.toThrow(/original|match/i);
  expect(f.calls).toHaveLength(1);
  const g = fixture();
  for (const source of [new Uint8Array(), new Uint8Array(5242881)])
    await expect(
      g.client.trackUploads.uploadText("asset", source, metadata, {
        idempotencyKey: idem,
      }),
    ).rejects.toThrow();
  expect(g.calls).toHaveLength(0);
});
it("does not swallow completion authorization errors or revive an aborted onSession callback", async () => {
  const f = fixture();
  f.state.probeError = { status: 403, type: "UPLOAD_SCOPE" };
  await expect(
    f.client.trackUploads.resumeText("session", bytes, { filename: "es.vtt" }),
  ).rejects.toMatchObject({ status: 403 });
  expect(f.calls.some((c) => c.url.hostname === "objects.example")).toBe(false);
  const g = fixture(),
    controller = new AbortController();
  await expect(
    g.client.trackUploads.uploadText("asset", bytes, metadata, {
      idempotencyKey: idem,
      signal: controller.signal,
      onSession: () => controller.abort(),
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(g.calls).toHaveLength(1);
});
it.each([
  ["S3 error", "<Error><Code>AccessDenied</Code></Error>"],
  ["unclosed result", "<ListPartsResult>"],
  [
    "external entity",
    '<!DOCTYPE x [<!ENTITY xx SYSTEM "file:///secret">]>' + list(),
  ],
  ["unexpected part", list(part.replace("<PartNumber>1", "<PartNumber>2"))],
  [
    "wrong byte count",
    list(part.replace(`<Size>${bytes.length}`, `<Size>${bytes.length + 1}`)),
  ],
  ["truncated list", list(part).replace("false", "true")],
  ["oversized XML", " ".repeat(65537)],
])("rejects %s before sending or completing source", async (_name, xml) => {
  const f = fixture();
  f.state.listXML = xml;
  await expect(
    f.client.trackUploads.resumeText("session", bytes, { filename: "es.vtt" }),
  ).rejects.toThrow();
  expect(f.put).toBeUndefined();
  expect(
    f.calls.some(
      (c) => c.url.hostname === "objects.example" && c.init.method === "POST",
    ),
  ).toBe(false);
});
it("treats HTTP200 S3 completion Error as failure and allows explicit resume of its retained part", async () => {
  const f = fixture();
  f.state.finishXML = "<Error><Code>InvalidPart</Code></Error>";
  await expect(
    f.client.trackUploads.uploadText("asset", bytes, metadata, {
      idempotencyKey: idem,
    }),
  ).rejects.toThrow();
  const putCount = f.calls.filter((c) => c.init.method === "PUT").length;
  f.state.finishXML =
    "<CompleteMultipartUploadResult><Key>assets/asset/text/track/source</Key><ETag>done</ETag></CompleteMultipartUploadResult>";
  await f.client.trackUploads.resumeText("session", bytes, {
    filename: "es.vtt",
  });
  expect(f.calls.filter((c) => c.init.method === "PUT")).toHaveLength(putCount);
});
it("rejects mismatched session identity and forbidden storage capability headers/URLs", async () => {
  const f = fixture();
  f.state.session.assetId = "another";
  await expect(
    f.client.trackUploads.uploadText("asset", bytes, metadata, {
      idempotencyKey: idem,
    }),
  ).rejects.toThrow();
  expect(f.put).toBeUndefined();
  for (const patch of [
    { signatureHeaders: { Authorization: "Basic secret" } },
    { signatureURL: "https://user:password@objects.example/source" },
  ]) {
    const g = fixture();
    Object.assign(g.state, patch);
    await expect(
      g.client.trackUploads.resumeText("session", bytes, {
        filename: "es.vtt",
      }),
    ).rejects.toThrow();
    expect(g.calls.some((c) => c.url.hostname === "objects.example")).toBe(
      false,
    );
  }
});

it("waits for durable asynchronous onSession persistence and stops transfer if that persistence fails", async () => {
  const f = fixture();
  let release!: () => void, entered!: () => void;
  const seen = new Promise<void>((resolve) => (entered = resolve)),
    gate = new Promise<void>((resolve) => (release = resolve));
  const saving = gate.then(() => {
    throw new Error("Session persistence failed");
  });
  void saving.catch(() => {});
  const pending = f.client.trackUploads.uploadText("asset", bytes, metadata, {
    idempotencyKey: idem,
    onSession: () => {
      entered();
      return saving;
    },
  });
  void pending.catch(() => {});
  try {
    await seen;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.calls).toHaveLength(1);
    release();
    await expect(pending).rejects.toThrow("Session persistence failed");
    expect(f.put).toBeUndefined();
  } finally {
    release();
    await pending.catch(() => {});
  }
});

it("waits for asynchronous progress and honors an abort before the next API effect", async () => {
  const f = fixture(),
    controller = new AbortController();
  let release!: () => void, entered!: () => void;
  const seen = new Promise<void>((resolve) => (entered = resolve)),
    gate = new Promise<void>((resolve) => (release = resolve));
  const pending = f.client.trackUploads.uploadText("asset", bytes, metadata, {
    idempotencyKey: idem,
    signal: controller.signal,
    onProgress: async () => {
      entered();
      await gate;
      controller.abort();
    },
  });
  void pending.catch(() => {});
  try {
    await seen;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.calls).toHaveLength(1);
    release();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(f.put).toBeUndefined();
  } finally {
    release();
    await pending.catch(() => {});
  }
});
it.each([
  [
    "unclosed sibling",
    list(part).replace("</ListPartsResult>", "<Broken></ListPartsResult>"),
  ],
  [
    "unknown entity",
    list(part).replace("accepted&amp;etag", "accepted&unknown;etag"),
  ],
  [
    "wrong listing key",
    list(part).replace(
      "<Key>assets/asset/text/track/source",
      "<Key>another/source",
    ),
  ],
  [
    "wrong listing upload",
    list(part).replace("<UploadId>multipart", "<UploadId>another-session"),
  ],
])(
  "rejects %s despite a valid retained part before any finalization",
  async (_name, xml) => {
    const f = fixture();
    f.state.listXML = xml;
    await expect(
      f.client.trackUploads.resumeText("session", bytes, {
        filename: "es.vtt",
      }),
    ).rejects.toThrow();
    expect(f.put).toBeUndefined();
    expect(
      f.calls.filter((c) => c.url.pathname.endsWith("/complete")),
    ).toHaveLength(1);
    expect(
      f.calls.some(
        (c) => c.url.hostname === "objects.example" && c.init.method === "POST",
      ),
    ).toBe(false);
  },
);
it.each([
  [
    "malformed completion child",
    "<CompleteMultipartUploadResult><Key>assets/asset/text/track/source</Key><Broken></CompleteMultipartUploadResult>",
  ],
  [
    "wrong completion key",
    "<CompleteMultipartUploadResult><Key>another/source</Key><ETag>done</ETag></CompleteMultipartUploadResult>",
  ],
])(
  "rejects %s without acknowledging a valid source to the API",
  async (_name, xml) => {
    const f = fixture();
    f.state.finishXML = xml;
    await expect(
      f.client.trackUploads.uploadText("asset", bytes, metadata, {
        idempotencyKey: idem,
      }),
    ).rejects.toThrow();
    expect(
      f.calls.filter((c) => c.url.pathname.endsWith("/complete")),
    ).toHaveLength(1);
  },
);
