export interface WebhookVerificationOptions {
  /** Unix seconds; defaults to the current wall clock. */
  now?: number;
  /** Maximum absolute delivery clock skew in seconds; zero means exact equality. */
  toleranceSeconds?: number;
  /** Default 1 MiB, maximum 16 MiB. Limit the HTTP request body before calling too. */
  maxBodyBytes?: number;
}
export interface WebhookEvent {
  id: string;
  type: string;
  created_at: string;
  environment: { id: string; name?: string };
  object: { id: string; type: string };
  data: unknown;
  [field: string]: unknown;
}
export type WebhookVerificationCode =
  | "malformed_header"
  | "invalid_signature"
  | "stale_timestamp"
  | "body_too_large"
  | "invalid_payload";
export class WebhookVerificationError extends Error {
  constructor(public readonly code: WebhookVerificationCode) {
    super(`Webhook verification failed: ${code}.`);
    this.name = "WebhookVerificationError";
  }
}
const fail = (code: WebhookVerificationCode): never => {
  throw new WebhookVerificationError(code);
};
const encoder = new TextEncoder();
function settings(options: WebhookVerificationOptions) {
  const now = options.now ?? Math.floor(Date.now() / 1000),
    tolerance = options.toleranceSeconds ?? 300,
    max = options.maxBodyBytes ?? 1024 * 1024;
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(tolerance) ||
    tolerance < 0 ||
    !Number.isSafeInteger(max) ||
    max < 1 ||
    max > 16 * 1024 * 1024
  )
    throw new TypeError("Invalid webhook verification options.");
  return { now, tolerance, max };
}
function snapshot(
  body: string | Uint8Array,
  max: number,
): Uint8Array<ArrayBuffer> {
  if (typeof body === "string") {
    if (body.length > max) fail("body_too_large");
    const bytes = encoder.encode(body);
    if (bytes.byteLength > max) fail("body_too_large");
    return bytes;
  }
  if (!(body instanceof Uint8Array))
    throw new TypeError("Raw webhook body must be a string or Uint8Array.");
  if (body.byteLength > max) fail("body_too_large");
  return new Uint8Array(body);
}
function headerValues(header: string) {
  if (
    typeof header !== "string" ||
    header.length > 8192 ||
    encoder.encode(header).byteLength > 8192
  )
    fail("malformed_header");
  const parts = header.split(",");
  if (parts.length > 32) fail("malformed_header");
  let timestamp: string | undefined;
  const signatures: Uint8Array<ArrayBuffer>[] = [];
  for (const part of parts) {
    const index = part.indexOf("=");
    if (index < 1) fail("malformed_header");
    const name = part.slice(0, index).trim(),
      value = part.slice(index + 1).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name) || !value) fail("malformed_header");
    if (name === "t") {
      if (
        timestamp !== undefined ||
        !/^(0|[1-9]\d{0,15})$/.test(value) ||
        !Number.isSafeInteger(Number(value))
      )
        fail("malformed_header");
      timestamp = value;
    } else if (name === "v1") {
      if (!/^[a-fA-F0-9]{64}$/.test(value) || signatures.length >= 8)
        fail("malformed_header");
      signatures.push(
        Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16)),
      );
    }
  }
  if (timestamp === undefined || !signatures.length) fail("malformed_header");
  return { timestamp, signatures };
}
/** Returns the same private byte snapshot that was authenticated; decoding never rereads the caller's buffer. */
async function verifiedBytes(
  body: string | Uint8Array,
  signature: string,
  secrets: string | readonly string[],
  options: WebhookVerificationOptions,
) {
  const { now, tolerance, max } = settings(options),
    bytes = snapshot(body, max);
  const keys =
    typeof secrets === "string"
      ? [secrets]
      : Array.isArray(secrets)
        ? [...secrets]
        : [];
  if (
    !keys.length ||
    keys.length > 8 ||
    keys.some(
      (key) => typeof key !== "string" || !key.length || key.length > 4096,
    )
  )
    throw new TypeError("Provide one to eight nonempty webhook secrets.");
  const { timestamp, signatures } = headerValues(signature);
  if (Math.abs(now - Number(timestamp)) > tolerance) fail("stale_timestamp");
  const prefix = encoder.encode(timestamp + "."),
    signed = new Uint8Array(prefix.length + bytes.length);
  signed.set(prefix);
  signed.set(bytes, prefix.length);
  for (const secret of keys) {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    for (const candidate of signatures)
      if (await crypto.subtle.verify("HMAC", key, candidate, signed))
        return bytes;
  }
  return fail("invalid_signature");
}
/** Authentication only. Does not parse JSON or deduplicate a verified delivery. */
export async function verifyWebhookSignature(
  body: string | Uint8Array,
  signature: string,
  secrets: string | readonly string[],
  options: WebhookVerificationOptions = {},
): Promise<void> {
  await verifiedBytes(body, signature, secrets, options);
}
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;
/** Authenticate first, then decode the owned envelope; new event types and extra signed fields are preserved. */
export async function unwrapWebhook(
  body: string | Uint8Array,
  signature: string,
  secrets: string | readonly string[],
  options: WebhookVerificationOptions = {},
): Promise<WebhookEvent> {
  const bytes = await verifiedBytes(body, signature, secrets, options);
  let event: unknown;
  try {
    event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return fail("invalid_payload");
  }
  if (
    !record(event) ||
    !text(event.id) ||
    !text(event.type) ||
    !text(event.created_at) ||
    !Number.isFinite(Date.parse(event.created_at)) ||
    !("data" in event) ||
    !record(event.environment) ||
    !text(event.environment.id) ||
    (event.environment.name !== undefined &&
      typeof event.environment.name !== "string") ||
    !record(event.object) ||
    !text(event.object.id) ||
    !text(event.object.type)
  )
    return fail("invalid_payload");
  return event as unknown as WebhookEvent;
}
