import { administrationPolicy } from "../../../../../packages/core/workspace/administration-policy.js";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import {
  hashPassword,
  verifyPassword,
} from "../../../../../packages/core/identity/passwords.js";
import { apiError } from "../../shared/auth.js";
import {
  getSession,
  checkOrigin,
  digest,
  createSession,
  sessionCookie,
} from "./session.js";
import { invalidatePasswordResets } from "./password-recovery.js";
import {
  beginMfaLogin,
  sessionResponse,
  challengeResponse,
} from "./mfa-login.js";
import { invalidateMfaPending } from "../../../../../packages/core/identity/mfa.js";
const credentials = {
  type: "object",
  additionalProperties: false,
  required: ["email", "password"],
  properties: {
    email: { type: "string", format: "email", maxLength: 254 },
    password: { type: "string", minLength: 1, maxLength: 256 },
  },
};
export async function dashboardAuthRoutes(app: FastifyInstance) {
  app.get("/dashboard/capabilities", async (req, reply) => {
    await getSession(req);
    reply.header("Cache-Control", "no-store");
    return administrationPolicy();
  });
  // A fixed dummy hash makes missing-user and wrong-password requests perform the same KDF.
  const dummy = await hashPassword(randomUUID());
  app.post<{ Body: { email: string; password: string } }>(
    "/dashboard/login",
    {
      schema: {
        body: credentials,
        tags: ["Dashboard"],
        security: [],
        response: { 200: sessionResponse, 202: challengeResponse },
      },
    },
    async (req, reply) => {
      checkOrigin(req);
      const email = req.body.email.toLowerCase().trim();
      const allowed = await transaction(async (db) => {
        for (const key of [digest("ip:" + req.ip), digest("email:" + email)]) {
          const r = await db.query(
            `INSERT INTO login_attempts(key_hash,attempts,expires_at) VALUES($1,1,now()+interval '15 minutes')
          ON CONFLICT(key_hash) DO UPDATE SET attempts=CASE WHEN login_attempts.expires_at<now() THEN 1 ELSE login_attempts.attempts+1 END,
          expires_at=CASE WHEN login_attempts.expires_at<now() THEN now()+interval '15 minutes' ELSE login_attempts.expires_at END RETURNING attempts`,
            [key],
          );
          if (r.rows[0].attempts > 20) return false;
        }
        return true;
      });
      if (!allowed)
        throw apiError(
          429,
          "RATE_LIMITED",
          "Too many attempts. Wait 15 minutes before trying again.",
        );
      const r = await pool.query(
        "SELECT * FROM dashboard_users WHERE email=$1",
        [email],
      );
      const u = r.rows[0];
      const valid = await verifyPassword(
        req.body.password,
        u?.password_hash ?? dummy,
      );
      if (!u || !valid)
        throw apiError(
          401,
          "INVALID_CREDENTIALS",
          "Incorrect email or password.",
        );
      const result = await transaction(async (db) => {
        const current = (
          await db.query(
            "SELECT password_hash FROM dashboard_users WHERE id=$1 FOR UPDATE",
            [u.id],
          )
        ).rows[0];
        if (!current || current.password_hash !== u.password_hash)
          throw apiError(
            401,
            "INVALID_CREDENTIALS",
            "Incorrect email or password.",
          );
        const mfa = await beginMfaLogin(db, u.id, current.password_hash);
        if (mfa) return mfa;
        const csrf = await createSession(u.id, reply, db);
        return { user: { id: u.id, email: u.email, name: u.name }, csrf };
      });
      reply.header("Cache-Control", "no-store");
      return "mfa_required" in result ? reply.code(202).send(result) : result;
    },
  );
  app.get(
    "/dashboard/session",
    { schema: { tags: ["Dashboard"], security: [] } },
    async (req, reply) => {
      const s = await getSession(req);
      reply.header("Cache-Control", "no-store");
      return { user: { id: s.id, email: s.email, name: s.name }, csrf: s.csrf };
    },
  );
  app.post(
    "/dashboard/logout",
    { schema: { tags: ["Dashboard"], security: [] } },
    async (req, reply) => {
      const s = await getSession(req);
      await pool.query("DELETE FROM dashboard_sessions WHERE token_hash=$1", [
        s.tokenHash,
      ]);
      sessionCookie(reply, "", 0);
      return reply.code(204).send();
    },
  );
  app.post<{ Body: { currentPassword: string; newPassword: string } }>(
    "/dashboard/password",
    {
      schema: {
        tags: ["Dashboard"],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["currentPassword", "newPassword"],
          properties: {
            currentPassword: { type: "string", maxLength: 256 },
            newPassword: { type: "string", minLength: 12, maxLength: 256 },
          },
        },
      },
    },
    async (req, reply) => {
      const s = await getSession(req);
      const user = await pool.query(
        "SELECT password_hash FROM dashboard_users WHERE id=$1",
        [s.id],
      );
      if (
        !(await verifyPassword(
          req.body.currentPassword,
          user.rows[0].password_hash,
        ))
      )
        throw apiError(
          401,
          "INVALID_CREDENTIALS",
          "Incorrect current password.",
        );
      const hash = await hashPassword(req.body.newPassword);
      const csrf = await transaction(async (db) => {
        const current = (
          await db.query(
            "SELECT password_hash FROM dashboard_users WHERE id=$1 FOR UPDATE",
            [s.id],
          )
        ).rows[0];
        if (
          !(
            await db.query(
              "SELECT 1 FROM dashboard_sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>clock_timestamp()",
              [s.tokenHash, s.id],
            )
          ).rowCount
        )
          throw apiError(
            401,
            "SESSION_REQUIRED",
            "Your session has expired. Sign in again.",
          );
        if (!current || current.password_hash !== user.rows[0].password_hash)
          throw apiError(
            401,
            "INVALID_CREDENTIALS",
            "Incorrect current password.",
          );
        await db.query(
          "UPDATE dashboard_users SET password_hash=$2 WHERE id=$1",
          [s.id, hash],
        );
        await db.query("DELETE FROM dashboard_sessions WHERE user_id=$1", [
          s.id,
        ]);
        await invalidatePasswordResets(db, s.id);
        await invalidateMfaPending(db, s.id);
        return createSession(s.id, reply, db);
      });
      return { csrf };
    },
  );
}
