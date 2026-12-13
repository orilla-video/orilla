import { createHmac, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { transaction } from "../infrastructure/db.js";
const blocked = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(ip, bits, "ipv4");
// IPv6 destinations must be global unicast; deny mapped, local and translation ranges.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [ip, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  blocked.addSubnet(ip, bits, "ipv6");
export function isPublicAddress(ip: string) {
  const family = isIP(ip);
  return family === 4
    ? !blocked.check(ip, "ipv4")
    : family === 6 && globalV6.check(ip, "ipv6") && !blocked.check(ip, "ipv6");
}
export function validateWebhookAddress(address: string) {
  const url = new URL(address);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Invalid webhook address");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (
    hostname === "localhost" ||
    (isIP(hostname) && !isPublicAddress(hostname))
  )
    throw new Error("Webhook must use a public address");
  return url;
}
export function webhookSignature(
  body: string,
  secret: string,
  timestamp = Math.floor(Date.now() / 1000),
) {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}
export type WebhookTransport = (
  address: string,
  body: string,
  signature: string,
) => Promise<number>;
export const sendWebhook: WebhookTransport = async (
  address,
  body,
  signature,
) => {
  const url = validateWebhookAddress(address);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await lookup(hostname, { all: true });
  if (!addresses.length || addresses.some((x) => !isPublicAddress(x.address)))
    throw new Error("destination_blocked");
  // Pin the resolved address to this request, preventing DNS rebinding. No redirects.
  const target = addresses[0];
  return new Promise<number>((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: "POST",
        agent: false,
        family: target.family,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "Mux-Signature": signature,
          "User-Agent": "Orilla-Webhooks/1.0",
        },
        lookup: ((
          _hostname: unknown,
          options: { all?: boolean },
          callback: (...args: unknown[]) => void,
        ) =>
          options.all
            ? callback(null, [target])
            : callback(null, target.address, target.family)) as never,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        response.destroy();
        resolve(status);
      },
    );
    const timer = setTimeout(
      () => request.destroy(new Error("delivery_timeout")),
      10000,
    );
    request.on("close", () => clearTimeout(timer));
    request.on("error", reject);
    request.end(body);
  });
};
export async function dispatchWebhooks(
  transport: WebhookTransport = sendWebhook,
) {
  // Commit the attempt before I/O. A crash preserves its unknown outcome and
  // consumes the retry budget. The 30s claim outlasts the transport's 10s timeout.
  const claim = await transaction(async (db) => {
    const rows =
      await db.query(`SELECT d.*,e.payload,w.address,w.signing_secret FROM webhook_deliveries d
      JOIN webhook_events e ON e.id=d.event_id JOIN webhook_endpoints w ON w.id=d.endpoint_id
      WHERE d.delivered_at IS NULL AND d.attempts<12 AND d.next_attempt_at<=now() AND w.enabled
      ORDER BY d.next_attempt_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`);
    const row = rows.rows[0];
    if (!row) return null;
    const token = randomUUID();
    await db.query(
      `UPDATE webhook_deliveries SET attempts=attempts+1,attempt_token=$2,
      last_status=NULL,last_error='delivery_outcome_unknown',next_attempt_at=now()+interval '30 seconds' WHERE id=$1`,
      [row.id, token],
    );
    const attempt = (
      await db.query(
        `INSERT INTO webhook_attempts(delivery_id,error)
      VALUES($1,'delivery_outcome_unknown') RETURNING id`,
        [row.id],
      )
    ).rows[0];
    // This snapshot survives deletion of the endpoint/delivery and failed finalization.
    await db.query(
      `UPDATE data_incident_notifications SET attempts=attempts+1,last_attempt_at=now(),
      delivered_at=NULL,last_status=NULL,last_error='delivery_outcome_unknown' WHERE delivery_id=$1`,
      [row.id],
    );
    return { ...row, token, attemptId: attempt.id, attempts: row.attempts + 1 };
  });
  if (!claim) return;
  const body = JSON.stringify(claim.payload);
  let status: number | null = null,
    error: string | null = null;
  try {
    status = await transport(
      claim.address,
      body,
      webhookSignature(body, claim.signing_secret),
    );
    if (status < 200 || status >= 300) error = "http_error";
  } catch {
    error = "delivery_failed";
  }
  await transaction(async (db) => {
    const row = await db.query(
      `SELECT id FROM webhook_deliveries WHERE id=$1 AND attempt_token=$2 FOR UPDATE`,
      [claim.id, claim.token],
    );
    // A newer claim/replay or deletion fences a late result from overwriting it.
    if (!row.rowCount) return;
    await db.query(
      `UPDATE webhook_deliveries SET attempt_token=NULL,last_status=$2,last_error=$3,
      delivered_at=CASE WHEN $3::text IS NULL THEN now() ELSE NULL END,next_attempt_at=now()+$4*interval '1 second' WHERE id=$1`,
      [claim.id, status, error, Math.min(3600, 2 ** claim.attempts * 5)],
    );
    await db.query(
      "UPDATE webhook_attempts SET status=$2,error=$3 WHERE id=$1",
      [claim.attemptId, status, error],
    );
    await db.query(
      `UPDATE data_incident_notifications SET delivered_at=CASE WHEN $3::text IS NULL THEN now() ELSE NULL END,
      last_status=$2,last_error=$3 WHERE delivery_id=$1`,
      [claim.id, status, error],
    );
  });
}
