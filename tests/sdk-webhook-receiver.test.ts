import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { webhookSignature } from "../packages/core/notifications/webhooks.js";
import {
  Orilla,
  verifyWebhookSignature,
  unwrapWebhook,
  WebhookVerificationError,
} from "../packages/sdk/src/index.js";
const now = 1800000000,
  secret = "test-endpoint-secret";
const event = {
  id: "event-id",
  type: "video.asset.ready",
  created_at: "2020-01-01T00:00:00Z",
  environment: { id: "environment-id", name: "Test" },
  object: { type: "asset", id: "asset-id" },
  data: { id: "asset-id", meta: { title: "Vídeo 🎥 日本語" } },
  future_field: { kept: true },
};
const body = JSON.stringify(event),
  signed = (raw: string = body, t = now, key = secret) =>
    webhookSignature(raw, key, t);
describe("owned webhook receiver", () => {
  it("verifies actual emitter UTF8 bytes and preserves old event dates, unknown fields and event types", async () => {
    await expect(
      verifyWebhookSignature(body, signed(), secret, { now }),
    ).resolves.toBeUndefined();
    expect(
      await unwrapWebhook(Buffer.from(body), signed(), secret, { now }),
    ).toEqual(event);
    const future = JSON.stringify({ ...event, type: "future.new.event" });
    expect(
      (await unwrapWebhook(future, signed(future), secret, { now })).type,
    ).toBe("future.new.event");
  });
  it("authenticates a stable byte snapshot before callers mutate buffers, views or the secret array", async () => {
    const backing = Buffer.concat([
        Buffer.from("prefix"),
        Buffer.from(body),
        Buffer.from("suffix"),
      ]),
      view = backing.subarray(6, -6),
      keys = [secret];
    const options = { now },
      pending = unwrapWebhook(view, signed(), keys, options);
    view.fill(0);
    keys[0] = "changed";
    options.now = 0;
    expect(await pending).toEqual(event);
  });
  it("rejects changed whitespace, bytes, wrong secret and reserialized JSON without leaking values", async () => {
    for (const [raw, key] of [
      [body + " ", secret],
      [body.replace("Vídeo", "Other"), secret],
      [body, "wrong-key"],
    ] as const) {
      await expect(
        unwrapWebhook(raw, signed(), key, { now }),
      ).rejects.toMatchObject({ code: "invalid_signature" });
    }
    try {
      await unwrapWebhook(body, signed(), "do-not-print-this-secret", { now });
    } catch (e) {
      expect(e).toBeInstanceOf(WebhookVerificationError);
      expect((e as Error).message).not.toMatch(
        /do-not-print|Vídeo|event-id|v1=/,
      );
    }
  });
  it("uses delivery signature time with inclusive clock-skew boundaries and rejects past/future expiry", async () => {
    for (const timestamp of [now - 300, now, now + 300])
      await expect(
        verifyWebhookSignature(body, signed(body, timestamp), secret, { now }),
      ).resolves.toBeUndefined();
    for (const timestamp of [now - 301, now + 301])
      await expect(
        verifyWebhookSignature(body, signed(body, timestamp), secret, { now }),
      ).rejects.toMatchObject({ code: "stale_timestamp" });
    await expect(
      verifyWebhookSignature(body, signed(), secret, {
        now,
        toleranceSeconds: 0,
      }),
    ).resolves.toBeUndefined();
  });
  it("supports current/previous keys and multiple v1 signatures, ignoring well-formed future versions", async () => {
    const invalid = "0".repeat(64),
      header = `v2=future, t=${now}, v1=${invalid}, ${signed().split(",")[1]}`;
    await expect(
      verifyWebhookSignature(body, header, ["previous-key", secret], { now }),
    ).resolves.toBeUndefined();
    await expect(
      verifyWebhookSignature(
        body,
        signed(body, now, "previous-key"),
        ["previous-key", secret],
        { now },
      ),
    ).resolves.toBeUndefined();
  });
  it.each([
    "",
    `v1=${"a".repeat(64)}`,
    `t=${now}`,
    `t=${now},t=${now},v1=${"a".repeat(64)}`,
    `t=0${now},v1=${"a".repeat(64)}`,
    `t=1e9,v1=${"a".repeat(64)}`,
    `t=${now},v1=not-hex`,
    `t=${now},v1=${"a".repeat(63)}`,
  ])("rejects malformed signature header %#", async (header) => {
    await expect(
      verifyWebhookSignature(body, header, secret, { now }),
    ).rejects.toMatchObject({ code: "malformed_header" });
  });
  it("bounds candidate counts, header/body sizes and validates verification configuration", async () => {
    await expect(
      verifyWebhookSignature(
        body,
        `t=${now},` +
          Array(9)
            .fill(`v1=${"a".repeat(64)}`)
            .join(","),
        secret,
        { now },
      ),
    ).rejects.toMatchObject({ code: "malformed_header" });
    await expect(
      verifyWebhookSignature(body, "a".repeat(8193), secret, { now }),
    ).rejects.toMatchObject({ code: "malformed_header" });
    await expect(
      verifyWebhookSignature(body, signed(), secret, { now, maxBodyBytes: 3 }),
    ).rejects.toMatchObject({ code: "body_too_large" });
    for (const options of [
      { now: NaN },
      { toleranceSeconds: -1 },
      { maxBodyBytes: 0 },
    ])
      await expect(
        verifyWebhookSignature(body, signed(), secret, options),
      ).rejects.toBeInstanceOf(TypeError);
    for (const keys of ["", [], Array(9).fill(secret)])
      await expect(
        verifyWebhookSignature(body, signed(), keys, { now }),
      ).rejects.toBeInstanceOf(TypeError);
  });
  it("verifies before decoding, then rejects signed invalid UTF8/JSON/envelopes without payload echoes", async () => {
    await expect(
      unwrapWebhook("not JSON", signed(), secret, { now }),
    ).rejects.toMatchObject({ code: "invalid_signature" });
    for (const raw of [
      "not JSON",
      "null",
      "[]",
      JSON.stringify({ id: "missing fields" }),
    ])
      await expect(
        unwrapWebhook(raw, signed(raw), secret, { now }),
      ).rejects.toMatchObject({ code: "invalid_payload" });
    const invalid = Buffer.from([0xff]),
      signature = `t=${now},v1=${createHmac("sha256", secret).update(`${now}.`).update(invalid).digest("hex")}`;
    await expect(
      verifyWebhookSignature(invalid, signature, secret, { now }),
    ).resolves.toBeUndefined();
    await expect(
      unwrapWebhook(invalid, signature, secret, { now }),
    ).rejects.toMatchObject({ code: "invalid_payload" });
  });
  it("offers receiver helpers independently and through client.webhooks without API requests", async () => {
    const sdk = new Orilla({
      baseURL: "https://example.com",
      tokenId: "id",
      tokenSecret: "secret",
      fetch: async () => {
        throw Error("Unexpected request");
      },
    });
    expect(await sdk.webhooks.unwrap(body, signed(), secret, { now })).toEqual(
      event,
    );
    await expect(
      sdk.webhooks.verifySignature(body, signed(), secret, { now }),
    ).resolves.toBeUndefined();
  });
});
