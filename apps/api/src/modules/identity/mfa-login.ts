import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import type { FastifyInstance } from "fastify";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import {
  consumeMfaProof,
  credentialDigest,
  takeMfaBudget,
} from "../../../../../packages/core/identity/mfa.js";
import { checkOrigin, createSession, digest } from "./session.js";
import { apiError } from "../../shared/auth.js";

export const sessionResponse = {
  type: "object",
  required: ["user", "csrf"],
  properties: {
    user: {
      type: "object",
      required: ["id", "email", "name"],
      properties: {
        id: { type: "string" },
        email: { type: "string" },
        name: { type: "string" },
      },
    },
    csrf: { type: "string" },
  },
};
export const challengeResponse = {
  type: "object",
  required: ["mfa_required", "challenge", "expires_at"],
  properties: {
    mfa_required: { type: "boolean", enum: [true] },
    challenge: { type: "string" },
    expires_at: { type: "string" },
  },
};
/** Caller already locked and rechecked the password hash on dashboard_users. */
export async function beginMfaLogin(
  db: PoolClient,
  userId: string,
  passwordHash: string,
) {
  const active = (
    await db.query("SELECT generation FROM dashboard_mfa WHERE user_id=$1", [
      userId,
    ])
  ).rows[0];
  if (!active) return null;
  await db.query(
    "DELETE FROM dashboard_mfa_challenges WHERE user_id=$1 AND expires_at<clock_timestamp()",
    [userId],
  );
  const token = randomBytes(32).toString("base64url");
  const row = (
    await db.query(
      "INSERT INTO dashboard_mfa_challenges(token_hash,user_id,credential_digest,mfa_generation,expires_at) VALUES($1,$2,$3,$4,clock_timestamp()+interval '5 minutes') RETURNING expires_at",
      [
        digest(token),
        userId,
        credentialDigest(passwordHash),
        active.generation,
      ],
    )
  ).rows[0];
  return {
    mfa_required: true as const,
    challenge: token,
    expires_at: row.expires_at.toISOString(),
  };
}
export async function mfaLoginRoutes(app: FastifyInstance) {
  app.post<{ Body: { challenge: string; code: string } }>(
    "/dashboard/login/mfa",
    {
      schema: {
        tags: ["Dashboard"],
        security: [],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["challenge", "code"],
          properties: {
            challenge: { type: "string", maxLength: 100 },
            code: { type: "string", minLength: 1, maxLength: 64 },
          },
        },
        response: { 200: sessionResponse },
      },
    },
    async (req, reply) => {
      checkOrigin(req);
      reply.header("Cache-Control", "no-store");
      if (
        !(await transaction((db) =>
          takeMfaBudget(db, "mfa:login:ip:" + req.ip),
        ))
      )
        throw apiError(
          429,
          "RATE_LIMITED",
          "Too many attempts. Wait 15 minutes and sign in again.",
        );
      const invalid = () =>
        apiError(
          401,
          "INVALID_MFA",
          "Invalid code or request. Use a new code or sign in again.",
        );
      if (!/^[A-Za-z0-9_-]{43}$/.test(req.body.challenge)) throw invalid();
      const tokenHash = digest(req.body.challenge),
        hint = (
          await pool.query(
            "SELECT user_id FROM dashboard_mfa_challenges WHERE token_hash=$1",
            [tokenHash],
          )
        ).rows[0];
      if (!hint) throw invalid();
      const result = await transaction(async (db) => {
        const user = (
          await db.query(
            "SELECT id,email,name,password_hash FROM dashboard_users WHERE id=$1 FOR UPDATE",
            [hint.user_id],
          )
        ).rows[0];
        if (!user) return null;
        const row = (
          await db.query(
            "SELECT * FROM dashboard_mfa_challenges WHERE token_hash=$1 AND consumed_at IS NULL AND attempts<5 AND expires_at>clock_timestamp() FOR UPDATE",
            [tokenHash],
          )
        ).rows[0];
        const active = (
          await db.query(
            "SELECT generation FROM dashboard_mfa WHERE user_id=$1",
            [user.id],
          )
        ).rows[0];
        if (
          !row ||
          row.credential_digest !== credentialDigest(user.password_hash) ||
          row.mfa_generation !== active?.generation
        )
          return null;
        const valid = await consumeMfaProof(db, user.id, req.body.code);
        await db.query(
          "UPDATE dashboard_mfa_challenges SET attempts=attempts+1,consumed_at=CASE WHEN $2 OR attempts>=4 THEN clock_timestamp() ELSE NULL END WHERE token_hash=$1",
          [tokenHash, valid],
        );
        if (!valid) return null;
        const csrf = await createSession(user.id, reply, db);
        return {
          user: { id: user.id, email: user.email, name: user.name },
          csrf,
        };
      });
      if (!result) throw invalid();
      return result;
    },
  );
}
