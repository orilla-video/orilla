import { createHmac, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { hashPassword } from "../../../../../packages/core/identity/passwords.js";
import { apiError } from "../../shared/auth.js";
import { checkOrigin, digest, sessionCookie } from "./session.js";

export function passwordResetToken(id: string, userId: string) {
  return (
    id +
    "." +
    createHmac("sha256", config.signingSecret)
      .update("password-reset:v1:" + id + ":" + userId)
      .digest("base64url")
  );
}
export async function invalidatePasswordResets(
  db: Pick<PoolClient, "query">,
  userId: string,
) {
  await db.query(
    "UPDATE dashboard_password_resets SET consumed_at=clock_timestamp() WHERE user_id=$1 AND consumed_at IS NULL",
    [userId],
  );
}
async function budget(db: PoolClient, key: string, limit: number) {
  const result = await db.query(
    `INSERT INTO login_attempts(key_hash,attempts,expires_at) VALUES($1,1,now()+interval '15 minutes')
    ON CONFLICT(key_hash) DO UPDATE SET attempts=CASE WHEN login_attempts.expires_at<now() THEN 1 ELSE LEAST(login_attempts.attempts+1,1000000) END,
    expires_at=CASE WHEN login_attempts.expires_at<now() THEN now()+interval '15 minutes' ELSE login_attempts.expires_at END RETURNING attempts`,
    [digest(key)],
  );
  return result.rows[0].attempts <= limit;
}
import { invalidateMfaPending } from "../../../../../packages/core/identity/mfa.js";
const invalid = () =>
  apiError(
    400,
    "INVALID_RESET",
    "The link is invalid or has expired. Request a new one.",
  );
export async function passwordRecoveryRoutes(app: FastifyInstance) {
  app.get(
    "/dashboard/password-recovery",
    {
      schema: {
        tags: ["Dashboard"],
        security: [],
        response: {
          200: {
            type: "object",
            required: ["available"],
            properties: { available: { type: "boolean" } },
          },
        },
      },
    },
    async (_req, reply) => {
      reply.header("Cache-Control", "no-store");
      return { available: Boolean(config.smtp) };
    },
  );
  app.post<{ Body: { email: string } }>(
    "/dashboard/password-recovery",
    {
      schema: {
        tags: ["Dashboard"],
        security: [],
        response: {
          202: {
            description:
              "Request accepted without revealing whether the account exists.",
            type: "object",
            required: ["accepted"],
            properties: { accepted: { type: "boolean", enum: [true] } },
          },
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email"],
          properties: {
            email: { type: "string", format: "email", maxLength: 254 },
          },
        },
      },
    },
    async (req, reply) => {
      checkOrigin(req);
      reply.header("Cache-Control", "no-store");
      if (!config.smtp)
        throw apiError(
          503,
          "RECOVERY_UNAVAILABLE",
          "Email recovery is unavailable. Contact your administrator.",
        );
      const email = req.body.email.toLowerCase().trim();
      const allowed = await transaction(async (db) => {
        if (!(await budget(db, "recovery:request:ip:" + req.ip, 20)))
          return false;
        if (!(await budget(db, "recovery:request:email:" + email, 5)))
          return true;
        const user = (
          await db.query(
            "SELECT id FROM dashboard_users WHERE email=$1 FOR UPDATE",
            [email],
          )
        ).rows[0];
        if (user) {
          const id = randomUUID();
          await db.query(
            "INSERT INTO dashboard_password_resets(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '30 minutes')",
            [id, user.id, digest(passwordResetToken(id, user.id))],
          );
        }
        return true;
      });
      if (!allowed)
        throw apiError(
          429,
          "RATE_LIMITED",
          "Too many requests. Wait 15 minutes before trying again.",
        );
      return reply.code(202).send({ accepted: true });
    },
  );
  app.post<{ Body: { token: string; newPassword: string } }>(
    "/dashboard/password-recovery/reset",
    {
      schema: {
        tags: ["Dashboard"],
        security: [],
        response: {
          204: {
            description:
              "Password updated and previous sessions revoked; no response body.",
            type: "null",
          },
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["token", "newPassword"],
          properties: {
            token: { type: "string", maxLength: 80 },
            newPassword: { type: "string", minLength: 12, maxLength: 256 },
          },
        },
      },
    },
    async (req, reply) => {
      checkOrigin(req);
      reply.header("Cache-Control", "no-store");
      if (
        !(await transaction((db) =>
          budget(db, "recovery:consume:ip:" + req.ip, 20),
        ))
      )
        throw apiError(
          429,
          "RATE_LIMITED",
          "Too many attempts. Wait 15 minutes before trying again.",
        );
      const { token, newPassword } = req.body;
      if (
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.[A-Za-z0-9_-]{43}$/i.test(
          token,
        )
      )
        throw invalid();
      const id = token.slice(0, 36),
        tokenHash = digest(token);
      const find = () =>
        pool.query(
          "SELECT user_id FROM dashboard_password_resets WHERE id=$1 AND token_hash=$2 AND consumed_at IS NULL AND expires_at>clock_timestamp()",
          [id, tokenHash],
        );
      const row = (await find()).rows[0];
      if (!row || digest(passwordResetToken(id, row.user_id)) !== tokenHash)
        throw invalid();
      const hash = await hashPassword(newPassword);
      await transaction(async (db) => {
        const user = await db.query(
          "SELECT id FROM dashboard_users WHERE id=$1 FOR UPDATE",
          [row.user_id],
        );
        if (!user.rowCount) throw invalid();
        const valid = await db.query(
          "SELECT id FROM dashboard_password_resets WHERE id=$1 AND user_id=$2 AND token_hash=$3 AND consumed_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE",
          [id, row.user_id, tokenHash],
        );
        if (!valid.rowCount) throw invalid();
        await db.query(
          "UPDATE dashboard_users SET password_hash=$2 WHERE id=$1",
          [row.user_id, hash],
        );
        await invalidatePasswordResets(db, row.user_id);
        await invalidateMfaPending(db, row.user_id);
        await db.query("DELETE FROM dashboard_sessions WHERE user_id=$1", [
          row.user_id,
        ]);
      });
      sessionCookie(reply, "", 0);
      return reply.code(204).send();
    },
  );
}
