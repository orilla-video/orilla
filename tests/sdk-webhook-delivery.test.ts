import { beforeAll, afterAll, it, expect } from "vitest";
import { createServer, type Server } from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import {
  dispatchWebhooks,
  webhookSignature,
} from "../packages/core/notifications/webhooks.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import {
  Orilla,
  unwrapWebhook,
  type WebhookEvent,
} from "../packages/sdk/src/index.js";
const tenant = randomUUID(),
  token = randomUUID(),
  apiSecret = randomBytes(24).toString("hex"),
  app = await buildApp();
let sdk: Orilla, receiver: Server, receiverURL: string, endpointSecret: string;
const received: WebhookEvent[] = [],
  processed = new Set<string>();
let failNext = true;
beforeAll(async () => {
  expect(
    (
      await pool.query(
        "SELECT count(*)::integer AS n FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id=d.endpoint_id WHERE d.delivered_at IS NULL AND d.attempts<12 AND w.enabled",
      )
    ).rows[0].n,
  ).toBe(0);
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "SDK webhook receiver test",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      token,
      hashSecret(apiSecret),
      tenant,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  sdk = new Orilla({
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    tokenId: token,
    tokenSecret: apiSecret,
  });
  receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const event = await unwrapWebhook(
        Buffer.concat(chunks),
        String(req.headers["mux-signature"] ?? ""),
        endpointSecret,
      );
      received.push(event);
      processed.add(event.id);
      res.statusCode = failNext ? 503 : 204;
      failNext = false;
    } catch {
      res.statusCode = 401;
    }
    res.end();
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  receiverURL = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/events`;
});
afterAll(async () => {
  receiver?.closeAllConnections();
  if (receiver) await new Promise<void>((r) => receiver.close(() => r()));
  await app.close();
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await pool.end();
});
it("receives actual dispatcher signatures, authenticates retries with stable IDs and rejects tampered callbacks", async () => {
  const endpoint = await sdk.webhooks.create("https://receiver.example/events");
  endpointSecret = endpoint.signing_secret;
  const upload = await sdk.uploads.create({
    cors_origin: "*",
    new_asset_settings: { meta: { title: "Vídeo de webhook 🎥" } },
  });
  const transport = async (
    address: string,
    body: string,
    signature: string,
  ) => {
    expect(address).toBe(endpoint.address);
    return (
      await fetch(receiverURL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Mux-Signature": signature,
        },
        body,
      })
    ).status;
  };
  await dispatchWebhooks(transport);
  expect(received).toHaveLength(1);
  const first = received[0];
  expect(first.type).toBe("video.upload.created");
  expect(first.environment.id).toBe(tenant);
  expect(first.object.id).toBe(upload.id);
  expect(first.data).not.toHaveProperty("url");
  await pool.query(
    "UPDATE webhook_deliveries SET next_attempt_at=now() WHERE endpoint_id=$1",
    [endpoint.id],
  );
  await dispatchWebhooks(transport);
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual(first);
  expect(processed.size).toBe(1);
  const delivery = (
    await pool.query(
      "SELECT attempts,last_status,delivered_at FROM webhook_deliveries WHERE event_id=$1",
      [first.id],
    )
  ).rows[0];
  expect(delivery).toMatchObject({ attempts: 2, last_status: 204 });
  expect(delivery.delivered_at).toBeTruthy();
  const body = JSON.stringify(first),
    timestamp = Math.floor(Date.now() / 1000);
  for (const [raw, signature] of [
    [body + " ", webhookSignature(body, endpointSecret)],
    [body, webhookSignature(body, "wrong-secret")],
    [body, webhookSignature(body, endpointSecret, timestamp - 301)],
  ] as const) {
    expect(
      (
        await fetch(receiverURL, {
          method: "POST",
          headers: { "Mux-Signature": signature },
          body: raw,
        })
      ).status,
    ).toBe(401);
  }
  expect(received).toHaveLength(2);
  await sdk.webhooks.delete(endpoint.id);
  await sdk.uploads.cancel(upload.id);
});
