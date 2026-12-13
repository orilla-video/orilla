import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isIP, BlockList } from "node:net";
const localPath = resolve(process.cwd(), ".local/runtime.json");
let local: Record<string, string> = {};
try {
  local = JSON.parse(readFileSync(localPath, "utf8"));
} catch {
  /* production uses env */
}
const value = (key: string, fallback = "") =>
  process.env[key] ?? local[key] ?? fallback;
const host = value("API_HOST", "127.0.0.1");
if (host !== "localhost" && !isIP(host)) throw new Error("Invalid API_HOST.");
const proxyHops = value("API_TRUST_PROXY_HOPS", "0");
if (!/^[012]$/.test(proxyHops))
  throw new Error("Invalid API_TRUST_PROXY_HOPS.");
const proxyAddresses = new BlockList();
for (const range of value("API_TRUSTED_PROXIES").split(",").filter(Boolean)) {
  const [address, prefix, extra] = range.trim().split("/");
  const version = isIP(address);
  const bits =
    prefix === undefined ? (version === 6 ? 128 : 32) : Number(prefix);
  if (
    !version ||
    extra !== undefined ||
    (prefix !== undefined && !/^\d+$/.test(prefix)) ||
    !Number.isInteger(bits) ||
    bits < 0 ||
    bits > (version === 6 ? 128 : 32)
  )
    throw new Error("Invalid API_TRUSTED_PROXIES.");
  proxyAddresses.addSubnet(address, bits, version === 6 ? "ipv6" : "ipv4");
}
export function trustProxy(address: string, hop: number) {
  if (hop >= Number(proxyHops)) return false;
  const normalized = address.replace(/^::ffff:/i, "");
  return (
    !!isIP(normalized) &&
    proxyAddresses.check(normalized, isIP(normalized) === 6 ? "ipv6" : "ipv4")
  );
}
const s3Endpoint = value("S3_ENDPOINT", "http://127.0.0.1:8338");
function publicStorageEndpoint() {
  const configured = process.env.S3_PUBLIC_ENDPOINT ?? local.S3_PUBLIC_ENDPOINT;
  if (configured === undefined) return s3Endpoint;
  try {
    const url = new URL(configured);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new Error(
      "Invalid S3_PUBLIC_ENDPOINT; use an HTTP(S) origin without credentials, path, query or fragment.",
    );
  }
}
const webOrigin = value("WEB_ORIGIN", "http://127.0.0.1:5178");
const mfaEncryptionKey = value("MFA_ENCRYPTION_KEY");
const notificationEncryptionKey = value("NOTIFICATION_ENCRYPTION_KEY");
if (
  notificationEncryptionKey &&
  !/^[a-f0-9]{64}$/i.test(notificationEncryptionKey)
)
  throw new Error("Invalid NOTIFICATION_ENCRYPTION_KEY; expected32bytes hex.");
if (mfaEncryptionKey && !/^[a-f0-9]{64}$/i.test(mfaEncryptionKey))
  throw new Error("Invalid MFA_ENCRYPTION_KEY; expected32bytes hex.");
function smtpConfiguration() {
  const host = value("SMTP_HOST"),
    from = value("SMTP_FROM");
  if (!host && !from && !value("SMTP_USER") && !value("SMTP_PASSWORD"))
    return null;
  const port = Number(value("SMTP_PORT", "587"));
  const mode = value("SMTP_TLS_MODE", "starttls");
  const user = value("SMTP_USER"),
    password = value("SMTP_PASSWORD");
  if (
    !host ||
    /[\s/\\@]/.test(host) ||
    !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(from) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !["starttls", "tls", "local"].includes(mode) ||
    Boolean(user) !== Boolean(password) ||
    (mode === "local" && !["localhost", "127.0.0.1", "::1"].includes(host))
  ) {
    throw new Error(
      "Invalid SMTP configuration. Configure host, single sender address, port, credentials and TLS mode.",
    );
  }
  return { host, from, port, mode, user, password };
}
const webOrigins = [webOrigin];
const localOrigin = new URL(webOrigin);
if (
  localOrigin.hostname === "localhost" ||
  localOrigin.hostname === "127.0.0.1"
) {
  localOrigin.hostname =
    localOrigin.hostname === "localhost" ? "127.0.0.1" : "localhost";
  webOrigins.push(localOrigin.origin);
}
const administrationMode = value("ORILLA_ADMINISTRATION_MODE", "standalone");
const installationId = value("ORILLA_INSTALLATION_ID").toLowerCase();
if (!["standalone", "managed"].includes(administrationMode))
  throw new Error("Invalid ORILLA_ADMINISTRATION_MODE.");
if (
  administrationMode === "managed" &&
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    installationId,
  )
)
  throw new Error("Managed mode requires ORILLA_INSTALLATION_ID.");
export const config = {
  administrationMode: administrationMode as "standalone" | "managed",
  installationId,
  sourceCommit: value("ORILLA_SOURCE_COMMIT", "development"),
  notificationEncryptionKey,
  mfaEncryptionKey,
  smtp: smtpConfiguration(),
  databaseUrl: value("DATABASE_URL"),
  host,
  s3Endpoint,
  s3PublicEndpoint: publicStorageEndpoint(),
  s3AccessKey: value("S3_ACCESS_KEY"),
  s3SecretKey: value("S3_SECRET_KEY"),
  bucket: value("S3_BUCKET", "video"),
  signingSecret: value("SIGNING_SECRET"),
  port: Number(value("API_PORT", "4321")),
  publicUrl: value("PUBLIC_URL", "http://127.0.0.1:4321"),
  webOrigin,
  webOrigins,
  ffmpeg: value("FFMPEG_PATH", "ffmpeg"),
  ffprobe: value("FFPROBE_PATH", "ffprobe"),
  maxBytes: 5 * 1024 ** 3,
  maxDuration: 7200,
  partSize: 16 * 1024 ** 2,
  workerMediaConcurrency: Number(value("WORKER_MEDIA_CONCURRENCY", "1")),
  workerMinimumTemporaryBytes: Number(value("WORKER_MIN_TEMPORARY_BYTES", "0")),
  workerMinimumTemporaryInodes: Number(
    value("WORKER_MIN_TEMPORARY_INODES", "0"),
  ),
  webhookHistoryRetentionDays: Number(
    value("WEBHOOK_HISTORY_RETENTION_DAYS", "90"),
  ),
  mediaHistoryRetentionDays: Number(
    value("MEDIA_HISTORY_RETENTION_DAYS", "90"),
  ),
  dataDailyEventBudget: Number(value("DATA_DAILY_EVENT_BUDGET", "1000000")),
  dataExportMaxRows: Number(value("DATA_EXPORT_MAX_ROWS", "100000")),
  dataExportMaxUncompressedBytes: Number(
    value("DATA_EXPORT_MAX_UNCOMPRESSED_BYTES", "134217728"),
  ),
  dataExportMaxCompressedBytes: Number(
    value("DATA_EXPORT_MAX_COMPRESSED_BYTES", "67108864"),
  ),
};
export function requireConfig() {
  for (const [setting, name] of [
    [config.workerMinimumTemporaryBytes, "WORKER_MIN_TEMPORARY_BYTES"],
    [config.workerMinimumTemporaryInodes, "WORKER_MIN_TEMPORARY_INODES"],
  ] as const)
    if (!Number.isSafeInteger(setting) || setting < 0)
      throw new Error(`Invalid ${name}.`);
  if (
    !Number.isInteger(config.workerMediaConcurrency) ||
    config.workerMediaConcurrency < 1 ||
    config.workerMediaConcurrency > 8
  )
    throw new Error("Invalid WORKER_MEDIA_CONCURRENCY.");
  if (
    !Number.isInteger(config.webhookHistoryRetentionDays) ||
    config.webhookHistoryRetentionDays < 0 ||
    config.webhookHistoryRetentionDays > 3650
  )
    throw new Error("Invalid WEBHOOK_HISTORY_RETENTION_DAYS.");
  if (
    !Number.isInteger(config.mediaHistoryRetentionDays) ||
    config.mediaHistoryRetentionDays < 0 ||
    config.mediaHistoryRetentionDays > 3650
  )
    throw new Error("Invalid MEDIA_HISTORY_RETENTION_DAYS.");
  for (const [limit, ceiling] of [
    [config.dataExportMaxRows, 100000],
    [config.dataExportMaxUncompressedBytes, 134217728],
    [config.dataExportMaxCompressedBytes, 67108864],
  ]) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > ceiling)
      throw new Error("Invalid Data export resource limit.");
  }
  if (
    !Number.isSafeInteger(config.dataDailyEventBudget) ||
    config.dataDailyEventBudget < 1 ||
    config.dataDailyEventBudget > 2_000_000_000
  )
    throw new Error("Invalid DATA_DAILY_EVENT_BUDGET.");
  for (const key of [
    "databaseUrl",
    "s3AccessKey",
    "s3SecretKey",
    "signingSecret",
  ] as const)
    if (!config[key])
      throw new Error(`Missing configuration: ${key}. Run pnpm setup:local.`);
}
