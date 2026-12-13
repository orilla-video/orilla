import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import { config } from "../infrastructure/config.js";
export type NotificationChannelType = "email" | "slack" | "pagerduty";
export type NotificationChannelKind = "all" | "threshold" | "anomaly";
export function notificationKey() {
  if (!config.notificationEncryptionKey)
    throw Object.assign(
      new Error("Notification encryption is not configured."),
      { statusCode: 503, code: "notification_unavailable" },
    );
  return Buffer.from(config.notificationEncryptionKey, "hex");
}
const aad = (tenant: string, id: string, type: NotificationChannelType) =>
  Buffer.from("orilla:notification:v1:" + tenant + ":" + id + ":" + type);
export function sealNotificationDestination(
  tenant: string,
  id: string,
  type: NotificationChannelType,
  value: string,
) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", notificationKey(), iv);
  cipher.setAAD(aad(tenant, id, type));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    data.toString("base64url"),
  ].join(".");
}
export function openNotificationDestination(
  tenant: string,
  id: string,
  type: NotificationChannelType,
  value: string,
) {
  const [version, iv, tag, data, ...extra] = value.split(".");
  if (version !== "v1" || extra.length || !iv || !tag || !data)
    throw new Error("Invalid notification destination.");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    notificationKey(),
    Buffer.from(iv, "base64url"),
  );
  decipher.setAAD(aad(tenant, id, type));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}
export const notificationCreationHash = (body: unknown) =>
  createHmac("sha256", notificationKey())
    .update(JSON.stringify(body))
    .digest("hex");
