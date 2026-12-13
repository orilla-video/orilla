import { createHash, createHmac, randomBytes } from "node:crypto";
import type { FastifyRequest, FastifyReply } from "fastify";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import type { PoolClient } from "pg";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { apiError } from "../../shared/auth.js";
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const csrfFor = (token: string) =>
  createHmac("sha256", config.signingSecret)
    .update("csrf:" + token)
    .digest("base64url");
export interface Session {
  id: string;
  email: string;
  name: string;
  tokenHash: string;
  csrf: string;
}
export const cookieToken = (req: FastifyRequest) =>
  req.headers.cookie
    ?.split(";")
    .map((v) => v.trim())
    .find((v) => v.startsWith("orilla_session="))
    ?.slice("orilla_session=".length) ?? "";
export function sessionCookie(
  reply: FastifyReply,
  token: string,
  expires = 7 * 86400,
) {
  reply.header(
    "Set-Cookie",
    `orilla_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${expires}${config.webOrigin.startsWith("https:") ? "; Secure" : ""}`,
  );
  reply.header("Cache-Control", "no-store");
}
export async function createSession(
  userId: string,
  reply: FastifyReply,
  db: Pick<PoolClient, "query"> = pool,
) {
  const token = randomBytes(32).toString("base64url");
  await db.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '7 days')",
    [digest(token), userId, digest(csrfFor(token))],
  );
  sessionCookie(reply, token);
  return csrfFor(token);
}
export function checkOrigin(req: FastifyRequest) {
  if (
    typeof req.headers.origin !== "string" ||
    !config.webOrigins.includes(req.headers.origin)
  )
    throw apiError(403, "ORIGIN_DENIED", "Origen no autorizado.");
}
export async function getSession(
  req: FastifyRequest,
  mutating = !["GET", "HEAD", "OPTIONS"].includes(req.method),
): Promise<Session> {
  const token = cookieToken(req);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token))
    throw apiError(401, "SESSION_REQUIRED", "Sign in to continue.");
  const result = await pool.query(
    "SELECT u.id,u.email,u.name,s.csrf_hash FROM dashboard_sessions s JOIN dashboard_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()",
    [digest(token)],
  );
  if (!result.rowCount)
    throw apiError(
      401,
      "SESSION_REQUIRED",
      "Your session has expired. Sign in again.",
    );
  if (mutating) {
    checkOrigin(req);
    const csrf = req.headers["x-csrf-token"];
    if (typeof csrf !== "string" || digest(csrf) !== result.rows[0].csrf_hash)
      throw apiError(403, "CSRF_INVALID", "Refresh the page and try again.");
  }
  return { ...result.rows[0], tokenHash: digest(token), csrf: csrfFor(token) };
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export async function authorizeEnvironment(
  req: FastifyRequest,
  id: string,
  required: "read" | "write" | "admin" = "read",
) {
  const session = await getSession(req);
  if (!uuid.test(id))
    throw apiError(404, "NOT_FOUND", "Environment not found.");
  const result = await pool.query(
    "SELECT e.*,m.role FROM environments e JOIN memberships m ON m.organization_id=e.organization_id WHERE e.id=$1 AND m.user_id=$2",
    [id, session.id],
  );
  if (!result.rowCount)
    throw apiError(404, "NOT_FOUND", "Environment not found.");
  const env = result.rows[0];
  if (
    (required === "admin" && env.role !== "admin") ||
    (required === "write" && env.role === "viewer")
  )
    throw apiError(403, "FORBIDDEN", "Your role does not allow this action.");
  req.tenantId = id;
  return { session, environment: env };
}
export async function authorizeOrganization(
  req: FastifyRequest,
  id: string,
  admin = false,
) {
  const session = await getSession(req);
  if (!uuid.test(id))
    throw apiError(404, "NOT_FOUND", "Organization not found.");
  const r = await pool.query(
    "SELECT o.*,m.role FROM organizations o JOIN memberships m ON m.organization_id=o.id WHERE o.id=$1 AND m.user_id=$2",
    [id, session.id],
  );
  if (!r.rowCount) throw apiError(404, "NOT_FOUND", "Organization not found.");
  if (admin && r.rows[0].role !== "admin")
    throw apiError(403, "FORBIDDEN", "The administrator role is required.");
  return { session, organization: r.rows[0] };
}
