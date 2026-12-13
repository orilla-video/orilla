import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { Secret, TOTP } from "otpauth";
import QRCode from "qrcode";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { verifyPassword } from "../../../../../packages/core/identity/passwords.js";
import {
  encryptTotp,
  decryptTotp,
  totpCounter,
  credentialDigest,
  consumeMfaProof,
  replaceMfaRecoveryCodes,
  invalidateMfaPending,
  takeMfaBudget,
  MfaUnavailable,
} from "../../../../../packages/core/identity/mfa.js";
import { getSession, createSession, type Session } from "./session.js";
import { apiError } from "../../shared/auth.js";

const passwordField = { type: "string", minLength: 1, maxLength: 256 },
  codeField = { type: "string", minLength: 1, maxLength: 64 };
const csrfResponse = {
  type: "object",
  required: ["csrf"],
  properties: { csrf: { type: "string" } },
};
const codesResponse = {
  type: "object",
  required: ["csrf", "recovery_codes"],
  properties: {
    ...csrfResponse.properties,
    recovery_codes: { type: "array", items: { type: "string" } },
  },
};
const emptyResponse = { type: "null" };
const invalid = () =>
  apiError(
    400,
    "INVALID_MFA",
    "Invalid code or pending setup. Use a new code or start setup again.",
  );
async function manage(req: FastifyRequest) {
  const session = await getSession(req);
  if (
    !(await transaction((db) => takeMfaBudget(db, "mfa:manage:ip:" + req.ip)))
  )
    throw apiError(
      429,
      "RATE_LIMITED",
      "Too many attempts. Wait 15 minutes before trying again.",
    );
  return session;
}
async function freshUser(db: PoolClient, session: Session) {
  const user = (
    await db.query("SELECT * FROM dashboard_users WHERE id=$1 FOR UPDATE", [
      session.id,
    ])
  ).rows[0];
  if (
    !user ||
    !(
      await db.query(
        "SELECT 1 FROM dashboard_sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>clock_timestamp()",
        [session.tokenHash, session.id],
      )
    ).rowCount
  )
    throw apiError(
      401,
      "SESSION_REQUIRED",
      "Your session has expired. Sign in again.",
    );
  return user;
}
async function passwordProof(session: Session, password: string) {
  const user = (
    await pool.query("SELECT password_hash FROM dashboard_users WHERE id=$1", [
      session.id,
    ])
  ).rows[0];
  if (!user || !(await verifyPassword(password, user.password_hash)))
    throw apiError(403, "INVALID_REAUTH", "Incorrect current password.");
  return user.password_hash as string;
}
async function renew(
  db: PoolClient,
  session: Session,
  reply: Parameters<typeof createSession>[1],
) {
  await invalidateMfaPending(db, session.id);
  await db.query("DELETE FROM dashboard_sessions WHERE user_id=$1", [
    session.id,
  ]);
  return createSession(session.id, reply, db);
}
export async function mfaRoutes(app: FastifyInstance) {
  app.get(
    "/dashboard/mfa",
    {
      schema: {
        tags: ["Dashboard"],
        security: [{ dashboardSession: [] }],
        response: {
          200: {
            type: "object",
            required: ["enabled", "available", "recovery_codes_remaining"],
            properties: {
              enabled: { type: "boolean" },
              available: { type: "boolean" },
              recovery_codes_remaining: { type: "integer" },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const session = await getSession(req);
      reply.header("Cache-Control", "no-store");
      const row = (
        await pool.query(
          "SELECT EXISTS(SELECT 1 FROM dashboard_mfa WHERE user_id=$1) AS enabled,(SELECT count(*)::int FROM dashboard_mfa_recovery_codes WHERE user_id=$1 AND used_at IS NULL) AS remaining",
          [session.id],
        )
      ).rows[0];
      return {
        enabled: row.enabled,
        available: Boolean(config.mfaEncryptionKey),
        recovery_codes_remaining: row.remaining,
      };
    },
  );
  app.post<{ Body: { password: string } }>(
    "/dashboard/mfa/enrollment",
    {
      schema: {
        tags: ["Dashboard"],
        security: [{ dashboardSession: [] }],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["password"],
          properties: { password: passwordField },
        },
        response: {
          201: {
            type: "object",
            required: ["id", "secret", "uri", "qr_data_url", "expires_at"],
            properties: {
              id: { type: "string" },
              secret: { type: "string" },
              uri: { type: "string" },
              qr_data_url: { type: "string" },
              expires_at: { type: "string" },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const session = await manage(req);
      reply.header("Cache-Control", "no-store");
      if (!config.mfaEncryptionKey) throw new MfaUnavailable();
      const passwordHash = await passwordProof(session, req.body.password),
        id = randomUUID();
      const secret = new Secret({ size: 20 }),
        totp = new TOTP({
          issuer: "Orilla",
          label: session.email,
          algorithm: "SHA1",
          digits: 6,
          period: 30,
          secret,
        });
      const uri = totp.toString(),
        qr = await QRCode.toDataURL(uri, {
          errorCorrectionLevel: "M",
          margin: 2,
          width: 224,
        });
      const expires = await transaction(async (db) => {
        const user = await freshUser(db, session);
        if (user.password_hash !== passwordHash)
          throw apiError(
            403,
            "INVALID_REAUTH",
            "The password has changed. Try again.",
          );
        if (
          (
            await db.query("SELECT 1 FROM dashboard_mfa WHERE user_id=$1", [
              session.id,
            ])
          ).rowCount
        )
          throw apiError(
            409,
            "MFA_ENABLED",
            "Two-factor authentication is already enabled.",
          );
        return (
          await db.query(
            "INSERT INTO dashboard_mfa_enrollments(user_id,id,secret_ciphertext,credential_digest,expires_at) VALUES($1,$2,$3,$4,clock_timestamp()+interval '10 minutes') ON CONFLICT(user_id) DO UPDATE SET id=EXCLUDED.id,secret_ciphertext=EXCLUDED.secret_ciphertext,credential_digest=EXCLUDED.credential_digest,expires_at=EXCLUDED.expires_at,attempts=0 RETURNING expires_at",
            [
              session.id,
              id,
              encryptTotp(session.id, secret.base32),
              credentialDigest(passwordHash),
            ],
          )
        ).rows[0].expires_at;
      });
      return reply.code(201).send({
        id,
        secret: secret.base32,
        uri,
        qr_data_url: qr,
        expires_at: expires.toISOString(),
      });
    },
  );
  app.delete<{ Params: { id: string } }>(
    "/dashboard/mfa/enrollment/:id",
    {
      schema: {
        tags: ["Dashboard"],
        security: [{ dashboardSession: [] }],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        response: { 204: emptyResponse },
      },
    },
    async (req, reply) => {
      const session = await getSession(req);
      reply.header("Cache-Control", "no-store");
      await transaction(async (db) => {
        await freshUser(db, session);
        await db.query(
          "DELETE FROM dashboard_mfa_enrollments WHERE user_id=$1 AND id=$2",
          [session.id, req.params.id],
        );
      });
      return reply.code(204).send();
    },
  );
  app.post<{ Body: { id: string; code: string } }>(
    "/dashboard/mfa/enrollment/confirm",
    {
      schema: {
        tags: ["Dashboard"],
        security: [{ dashboardSession: [] }],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["id", "code"],
          properties: {
            id: { type: "string", format: "uuid" },
            code: codeField,
          },
        },
        response: { 200: codesResponse },
      },
    },
    async (req, reply) => {
      const session = await manage(req);
      reply.header("Cache-Control", "no-store");
      const result = await transaction(async (db) => {
        const user = await freshUser(db, session),
          pending = (
            await db.query(
              "SELECT * FROM dashboard_mfa_enrollments WHERE user_id=$1 AND id=$2 AND expires_at>clock_timestamp() AND attempts<5 FOR UPDATE",
              [session.id, req.body.id],
            )
          ).rows[0];
        if (
          !pending ||
          pending.credential_digest !== credentialDigest(user.password_hash)
        )
          return null;
        const counter = totpCounter(
          decryptTotp(session.id, pending.secret_ciphertext),
          req.body.code.trim(),
        );
        await db.query(
          "UPDATE dashboard_mfa_enrollments SET attempts=attempts+1 WHERE user_id=$1",
          [session.id],
        );
        if (counter === null) return null;
        if (
          (
            await db.query("SELECT 1 FROM dashboard_mfa WHERE user_id=$1", [
              session.id,
            ])
          ).rowCount
        )
          return null;
        await db.query(
          "INSERT INTO dashboard_mfa(user_id,secret_ciphertext,generation,last_counter) VALUES($1,$2,$3,$4)",
          [session.id, pending.secret_ciphertext, randomUUID(), counter],
        );
        const codes = await replaceMfaRecoveryCodes(db, session.id),
          csrf = await renew(db, session, reply);
        return { csrf, recovery_codes: codes };
      });
      if (!result) throw invalid();
      return result;
    },
  );
  for (const action of ["rotate", "disable"] as const) {
    const handler = async (
      req: FastifyRequest<{ Body: { password: string; code: string } }>,
      reply: Parameters<typeof createSession>[1],
    ) => {
      const session = await manage(req);
      reply.header("Cache-Control", "no-store");
      const passwordHash = await passwordProof(session, req.body.password);
      const result = await transaction(async (db) => {
        const user = await freshUser(db, session);
        if (user.password_hash !== passwordHash)
          throw apiError(
            403,
            "INVALID_REAUTH",
            "The password has changed. Try again.",
          );
        if (!(await consumeMfaProof(db, session.id, req.body.code)))
          return null;
        let codes: string[] | undefined;
        if (action === "disable")
          await db.query("DELETE FROM dashboard_mfa WHERE user_id=$1", [
            session.id,
          ]);
        else {
          codes = await replaceMfaRecoveryCodes(db, session.id);
          await db.query(
            "UPDATE dashboard_mfa SET generation=$2 WHERE user_id=$1",
            [session.id, randomUUID()],
          );
        }
        const csrf = await renew(db, session, reply);
        return { csrf, ...(codes ? { recovery_codes: codes } : {}) };
      });
      if (!result) throw invalid();
      return result;
    };
    app.route<{ Body: { password: string; code: string } }>({
      method: action === "rotate" ? "POST" : "DELETE",
      url:
        action === "rotate"
          ? "/dashboard/mfa/recovery-codes"
          : "/dashboard/mfa",
      schema: {
        tags: ["Dashboard"],
        security: [{ dashboardSession: [] }],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["password", "code"],
          properties: { password: passwordField, code: codeField },
        },
        response: { 200: action === "rotate" ? codesResponse : csrfResponse },
      },
      handler,
    });
  }
}
