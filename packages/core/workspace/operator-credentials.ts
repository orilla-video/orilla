import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../infrastructure/db.js";
import { config } from "../infrastructure/config.js";
export const operatorError = (
  statusCode: number,
  code: string,
  message: string,
) => Object.assign(new Error(message), { statusCode, code });
export const operatorDigest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
export type OperatorScope = "provision" | "allocation";
export async function issueOperatorCredential(label: string) {
  if (config.administrationMode !== "managed" || !config.installationId)
    throw new Error(
      "Configure managed installation identity before issuing operator access.",
    );
  if (!label.trim() || label.length > 120)
    throw new Error("Invalid operator credential label.");
  const id = randomUUID(),
    token = randomBytes(32).toString("base64url");
  await pool.query(
    "INSERT INTO operator_credentials(id,installation_id,label,token_hash,scopes) VALUES($1,$2,$3,$4,$5)",
    [
      id,
      config.installationId,
      label.trim(),
      operatorDigest(token),
      ["provision", "allocation"],
    ],
  );
  return { id, token };
}
export async function revokeOperatorCredential(id: string) {
  await pool.query(
    "UPDATE operator_credentials SET revoked_at=clock_timestamp() WHERE id=$1 AND installation_id=$2",
    [id, config.installationId],
  );
}
export async function authenticateOperator(
  token: string,
  installation: string,
  scope: OperatorScope,
) {
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(token) ||
    installation !== config.installationId
  )
    throw operatorError(
      401,
      "OPERATOR_UNAUTHORIZED",
      "Invalid operator access.",
    );
  const r = await pool.query(
    "SELECT id FROM operator_credentials WHERE token_hash=$1 AND installation_id=$2 AND revoked_at IS NULL AND $3=ANY(scopes)",
    [operatorDigest(token), config.installationId, scope],
  );
  if (!r.rowCount)
    throw operatorError(
      401,
      "OPERATOR_UNAUTHORIZED",
      "Invalid operator access.",
    );
  return r.rows[0].id as string;
}
export async function recheckOperator(
  db: PoolClient,
  id: string,
  scope: OperatorScope,
) {
  const r = await db.query(
    "SELECT id FROM operator_credentials WHERE id=$1 AND installation_id=$2 AND revoked_at IS NULL AND $3=ANY(scopes) FOR SHARE",
    [id, config.installationId, scope],
  );
  if (!r.rowCount)
    throw operatorError(
      401,
      "OPERATOR_UNAUTHORIZED",
      "Invalid operator access.",
    );
}
