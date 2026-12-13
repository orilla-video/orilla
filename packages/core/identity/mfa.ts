import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import type { PoolClient } from "pg";
import { TOTP } from "otpauth";
import { config } from "../infrastructure/config.js";
import { pool } from "../infrastructure/db.js";

export class MfaUnavailable extends Error {
  statusCode = 503;
  code = "MFA_UNAVAILABLE";
  constructor() {
    super(
      "The authenticator app could not be verified. Use a recovery code or contact your administrator.",
    );
  }
}
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
export const credentialDigest = sha;
export function encryptTotp(userId: string, secret: string) {
  if (!config.mfaEncryptionKey) throw new MfaUnavailable();
  const iv = randomBytes(12),
    cipher = createCipheriv(
      "aes-256-gcm",
      Buffer.from(config.mfaEncryptionKey, "hex"),
      iv,
    );
  cipher.setAAD(Buffer.from("orilla:mfa:v1:" + userId));
  const encrypted = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    encrypted.toString("base64url"),
  ].join(".");
}
export function decryptTotp(userId: string, encrypted: string) {
  try {
    if (!config.mfaEncryptionKey) throw new Error();
    const [version, iv, tag, data, ...extra] = encrypted.split(".");
    if (version !== "v1" || extra.length || !iv || !tag || !data)
      throw new Error();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(config.mfaEncryptionKey, "hex"),
      Buffer.from(iv, "base64url"),
    );
    decipher.setAAD(Buffer.from("orilla:mfa:v1:" + userId));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(data, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new MfaUnavailable();
  }
}
export function totpCounter(secret: string, value: string) {
  if (!/^\d{6}$/.test(value)) return null;
  const timestamp = Date.now(),
    totp = new TOTP({ secret, algorithm: "SHA1", digits: 6, period: 30 });
  const delta = totp.validate({ token: value, timestamp, window: 1 });
  return delta === null ? null : Math.floor(timestamp / 30_000) + delta;
}
const recoveryDigest = (userId: string, value: string) =>
  sha("orilla:mfa-recovery:v1:" + userId + ":" + value);
/** Caller must hold the dashboard_users row lock throughout proof consumption. */
export async function consumeMfaProof(
  db: PoolClient,
  userId: string,
  raw: string,
): Promise<boolean> {
  const active = (
    await db.query("SELECT * FROM dashboard_mfa WHERE user_id=$1 FOR UPDATE", [
      userId,
    ])
  ).rows[0];
  if (!active) return false;
  const value = raw.trim().toLowerCase().replaceAll("-", "");
  if (/^[a-f0-9]{32}$/.test(value))
    return Boolean(
      (
        await db.query(
          "UPDATE dashboard_mfa_recovery_codes SET used_at=clock_timestamp() WHERE user_id=$1 AND code_hash=$2 AND used_at IS NULL RETURNING code_hash",
          [userId, recoveryDigest(userId, value)],
        )
      ).rowCount,
    );
  if (!/^\d{6}$/.test(value)) return false;
  const counter = totpCounter(
    decryptTotp(userId, active.secret_ciphertext),
    value,
  );
  if (
    counter === null ||
    (active.last_counter !== null && counter <= Number(active.last_counter))
  )
    return false;
  await db.query("UPDATE dashboard_mfa SET last_counter=$2 WHERE user_id=$1", [
    userId,
    counter,
  ]);
  return true;
}
export async function replaceMfaRecoveryCodes(db: PoolClient, userId: string) {
  const codes = Array.from({ length: 10 }, () =>
    randomBytes(16).toString("hex").match(/.{8}/g)!.join("-"),
  );
  await db.query("DELETE FROM dashboard_mfa_recovery_codes WHERE user_id=$1", [
    userId,
  ]);
  for (const code of codes)
    await db.query(
      "INSERT INTO dashboard_mfa_recovery_codes(user_id,code_hash) VALUES($1,$2)",
      [userId, recoveryDigest(userId, code.replaceAll("-", ""))],
    );
  return codes;
}
export async function invalidateMfaPending(db: PoolClient, userId: string) {
  await db.query("DELETE FROM dashboard_mfa_challenges WHERE user_id=$1", [
    userId,
  ]);
  await db.query("DELETE FROM dashboard_mfa_enrollments WHERE user_id=$1", [
    userId,
  ]);
}
export async function takeMfaBudget(db: PoolClient, key: string) {
  const r = await db.query(
    `INSERT INTO login_attempts(key_hash,attempts,expires_at) VALUES($1,1,now()+interval '15 minutes')
    ON CONFLICT(key_hash) DO UPDATE SET attempts=CASE WHEN login_attempts.expires_at<now() THEN 1 ELSE LEAST(login_attempts.attempts+1,1000000) END,
    expires_at=CASE WHEN login_attempts.expires_at<now() THEN now()+interval '15 minutes' ELSE login_attempts.expires_at END RETURNING attempts`,
    [sha(key)],
  );
  return r.rows[0].attempts <= 20;
}
export async function maintainMfa() {
  await pool.query(
    "DELETE FROM dashboard_mfa_challenges WHERE expires_at<now()-interval '24 hours' OR consumed_at<now()-interval '24 hours'",
  );
  await pool.query(
    "DELETE FROM dashboard_mfa_enrollments WHERE expires_at<now()-interval '24 hours'",
  );
}
