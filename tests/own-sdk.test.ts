import { afterAll, beforeAll, describe, it, expect } from "vitest";
import { createServer, type Server } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { importSPKI, jwtVerify } from "jose";
import {
  Orilla,
  OrillaAPIError,
  uploadFile,
  signPlaybackToken,
} from "../packages/sdk/src/index.js";

let server: Server, baseURL: string;
const seen: Array<{
  path: string;
  method: string;
  auth?: string;
  body: string;
}> = [];
beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({
      path: req.url!,
      method: req.method!,
      auth: req.headers.authorization,
      body,
    });
    if (req.url === "/upload/empty-range") {
      res.writeHead(308, { Range: "bytes=0-9" });
      return res.end();
    }
    if (req.url === "/video/v1/assets/slow") {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (req.url === "/video/v1/assets/redirect") {
      res.writeHead(302, { location: baseURL + "/redirected" });
      return res.end();
    }
    if (req.url === "/video/v1/assets/missing") {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          error: { type: "not_found", messages: ["Asset not found."] },
        }),
      );
    }
    if (req.method === "DELETE") {
      res.writeHead(204);
      return res.end();
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        data: req.url!.includes("?")
          ? [{ id: "asset-1" }]
          : { id: "asset-1", status: "ready" },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});
const client = () =>
  new Orilla({ baseURL, tokenId: "token-id", tokenSecret: "private-secret" });
describe("owned SDK transport", () => {
  it("uses own host Basic auth, explicit page results, typed mutations and empty deletes", async () => {
    const sdk = client();
    expect((await sdk.assets.list({ page: 2, limit: 3 })).data).toEqual([
      { id: "asset-1" },
    ]);
    await sdk.assets.update("asset-1", { meta: { title: "Owned title" } });
    await sdk.assets.delete("asset-1");
    expect(seen.slice(-3)).toMatchObject([
      {
        path: "/video/v1/assets?page=2&limit=3",
        method: "GET",
        auth:
          "Basic " + Buffer.from("token-id:private-secret").toString("base64"),
      },
      {
        method: "PATCH",
        body: JSON.stringify({ meta: { title: "Owned title" } }),
      },
      { method: "DELETE" },
    ]);
  });
  it("exposes HTTP error status/type without wrapping aborts, retrying mutations or following redirects", async () => {
    await expect(client().assets.retrieve("missing")).rejects.toMatchObject({
      status: 404,
      type: "not_found",
      messages: ["Asset not found."],
    });
    await expect(client().assets.retrieve("missing")).rejects.toBeInstanceOf(
      OrillaAPIError,
    );
    const before = seen.length;
    await expect(client().assets.retrieve("redirect")).rejects.toThrow();
    expect(seen.slice(before).map((r) => r.path)).toEqual([
      "/video/v1/assets/redirect",
    ]);
    const abort = new AbortController();
    abort.abort();
    await expect(
      client().assets.retrieve("slow", { signal: abort.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(
      new Orilla({
        baseURL,
        tokenId: "id",
        tokenSecret: "secret",
        timeoutMs: 5,
      }).assets.retrieve("slow"),
    ).rejects.toMatchObject({ name: "TimeoutError" });
  });
  it("rejects credential-bearing bases and path traversal, and builds URLs on the own domain", () => {
    expect(
      () =>
        new Orilla({
          baseURL: "https://id:secret@example.com",
          tokenId: "id",
          tokenSecret: "secret",
        }),
    ).toThrow();
    expect(() => client().assets.retrieve("..")).toThrow();
    expect(client().media.hlsURL("playback")).toBe(
      baseURL + "/stream/playback.m3u8",
    );
    expect(client().media.embedURL("playback", "signed-token")).toBe(
      baseURL + "/embed/playback?playback-token=signed-token",
    );
    expect(
      client().media.downloadURL("playback", "audio.m4a", "signed-token"),
    ).toBe(baseURL + "/stream/playback/audio.m4a?token=signed-token");
  });
});
it("uploads bounded chunks without Basic auth and resumes from authoritative server offset", async () => {
  const bytes = new Uint8Array(700000).fill(7),
    requests: Array<{ range: string; auth: string | null; length: number }> =
      [];
  let received = 262144;
  const uploadFetch: typeof fetch = async (_input, init) => {
    const headers = new Headers(init?.headers),
      range = headers.get("content-range")!;
    const body = init?.body as Uint8Array | undefined;
    requests.push({
      range,
      auth: headers.get("authorization"),
      length: body?.byteLength ?? 0,
    });
    if (range === `bytes */${bytes.length}`)
      return new Response(null, {
        status: 308,
        headers: { Range: `bytes=0-${received - 1}` },
      });
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range)!;
    expect(Number(match[1])).toBe(received);
    expect(Number(match[2]) + 1 - received).toBe(body!.byteLength);
    received = Number(match[2]) + 1;
    return new Response(null, {
      status: received === bytes.length ? 200 : 308,
      headers: { Range: `bytes=0-${received - 1}` },
    });
  };
  const progress: number[] = [];
  await uploadFile(
    baseURL + "/upload/capability?token=upload-only",
    new Blob([bytes]),
    {
      fetch: uploadFetch,
      chunkSize: 262144,
      onProgress: (n) => progress.push(n),
    },
  );
  expect(received).toBe(bytes.length);
  expect(requests.every((r) => r.auth === null && r.length <= 262144)).toBe(
    true,
  );
  expect(progress.at(-1)).toBe(bytes.length);
});
it("rejects a server upload offset beyond the source instead of declaring completion", async () => {
  await expect(
    uploadFile(baseURL + "/upload/cap", new Uint8Array(3), {
      fetch: async () =>
        new Response(null, { status: 308, headers: { Range: "bytes=0-9" } }),
    }),
  ).rejects.toThrow(/offset/i);
});
it("reads real HTTP 308 resumable responses without following redirects", async () => {
  await expect(
    uploadFile(baseURL + "/upload/empty-range", new Uint8Array(3)),
  ).rejects.toThrow(/offset/i);
});
it("signs a verifiable RS256 token using the API Base64 PEM key format and correct audience", async () => {
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const token = await signPlaybackToken(
    "owned-playback",
    {
      id: "owned-key",
      private_key: Buffer.from(pair.privateKey).toString("base64"),
    },
    { expiresIn: 120, audience: "v" },
  );
  const verified = await jwtVerify(
    token,
    await importSPKI(pair.publicKey, "RS256"),
    { subject: "owned-playback", audience: "v" },
  );
  expect(verified.payload.kid).toBe("owned-key");
  expect(verified.payload.exp! - verified.payload.iat!).toBe(120);
});

it("updates legacy MP4 settings and builds actual legacy file URLs on the own host", async () => {
  const sdk = client();
  await sdk.assets.setMP4Support("asset-1", "capped-1080p");
  expect(seen.at(-1)).toMatchObject({
    path: "/video/v1/assets/asset-1/mp4-support",
    method: "PUT",
    body: JSON.stringify({ mp4_support: "capped-1080p" }),
  });
  for (const name of ["capped-1080p.mp4", "high.mp4", "medium.mp4", "low.mp4"])
    expect(sdk.media.downloadURL("playback", name)).toBe(
      baseURL + "/stream/playback/" + name,
    );
});
