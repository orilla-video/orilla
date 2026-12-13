import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { hashPassword } from "../../../../../packages/core/identity/passwords.js";
import {
  authorizeOrganization,
  getSession,
  checkOrigin,
  digest,
  createSession,
} from "../identity/session.js";
import { apiError } from "../../shared/auth.js";
export async function dashboardInvitationRoutes(app: FastifyInstance) {
  app.post<{ Params: { org: string }; Body: { email: string; role: string } }>(
    "/dashboard/organizations/:org/invitations",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email", "role"],
          properties: {
            email: { type: "string", format: "email", maxLength: 254 },
            role: { type: "string", enum: ["admin", "member", "viewer"] },
          },
        },
      },
    },
    async (req, reply) => {
      const { session } = await authorizeOrganization(
        req,
        req.params.org,
        true,
      );
      const email = req.body.email.toLowerCase().trim(),
        token = randomBytes(32).toString("base64url"),
        id = randomUUID();
      await pool.query(
        "INSERT INTO invitations(id,organization_id,email,role,token_hash,expires_at,created_by) VALUES($1,$2,$3,$4,$5,now()+interval '7 days',$6)",
        [id, req.params.org, email, req.body.role, digest(token), session.id],
      );
      return reply
        .code(201)
        .header("Cache-Control", "no-store")
        .send({
          id,
          email,
          role: req.body.role,
          url: `${config.webOrigin}/invite#${token}`,
        });
    },
  );
  app.get<{ Params: { org: string } }>(
    "/dashboard/organizations/:org/invitations",
    async (req) => {
      await authorizeOrganization(req, req.params.org, true);
      const r = await pool.query(
        "SELECT id,email,role,expires_at,accepted_at FROM invitations WHERE organization_id=$1 ORDER BY created_at DESC LIMIT 100",
        [req.params.org],
      );
      return { data: r.rows };
    },
  );
  app.delete<{ Params: { org: string; id: string } }>(
    "/dashboard/organizations/:org/invitations/:id",
    async (req, reply) => {
      await authorizeOrganization(req, req.params.org, true);
      if (!/^[0-9a-f-]{36}$/.test(req.params.id))
        throw apiError(404, "NOT_FOUND", "Invitation not found.");
      const r = await pool.query(
        "DELETE FROM invitations WHERE id=$1 AND organization_id=$2 AND accepted_at IS NULL",
        [req.params.id, req.params.org],
      );
      if (!r.rowCount)
        throw apiError(404, "NOT_FOUND", "Invitation not found.");
      return reply.code(204).send();
    },
  );
  app.post<{ Body: { token: string } }>(
    "/dashboard/invitations/inspect",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["token"],
          properties: { token: { type: "string", maxLength: 100 } },
        },
        security: [],
      },
    },
    async (req, reply) => {
      checkOrigin(req);
      const r = await pool.query(
        `SELECT i.email,i.role,o.name AS organization,EXISTS(SELECT 1 FROM dashboard_users u WHERE u.email=i.email) AS existing_user
      FROM invitations i JOIN organizations o ON o.id=i.organization_id WHERE i.token_hash=$1 AND i.accepted_at IS NULL AND i.expires_at>now()`,
        [digest(req.body.token)],
      );
      if (!r.rowCount)
        throw apiError(
          404,
          "INVITATION_EXPIRED",
          "The invitation has expired or has already been used.",
        );
      return reply.header("Cache-Control", "no-store").send(r.rows[0]);
    },
  );
  app.post<{ Body: { token: string; name?: string; password?: string } }>(
    "/dashboard/invitations/accept",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["token"],
          properties: {
            token: { type: "string", maxLength: 100 },
            name: {
              type: "string",
              minLength: 1,
              maxLength: 120,
              pattern: "\\S",
            },
            password: { type: "string", minLength: 12, maxLength: 256 },
          },
        },
        security: [],
      },
    },
    async (req, reply) => {
      checkOrigin(req);
      // Only valid invitations may spend work hashing passwords.
      const invite = await pool.query(
        "SELECT email FROM invitations WHERE token_hash=$1 AND accepted_at IS NULL AND expires_at>now()",
        [digest(req.body.token)],
      );
      if (!invite.rowCount)
        throw apiError(
          404,
          "INVITATION_EXPIRED",
          "The invitation has expired or has already been used.",
        );
      const existing = await pool.query(
        "SELECT id FROM dashboard_users WHERE email=$1",
        [invite.rows[0].email],
      );
      let userId: string | undefined;
      let verifiedTokenHash: string | undefined;
      if (existing.rowCount) {
        const s = await getSession(req);
        if (s.id !== existing.rows[0].id)
          throw apiError(
            403,
            "WRONG_ACCOUNT",
            "Sign in with the email address on the invitation.",
          );
        userId = s.id;
        verifiedTokenHash = s.tokenHash;
      } else if (!req.body.name || !req.body.password)
        throw apiError(
          400,
          "PROFILE_REQUIRED",
          "Enter your name and a password with at least 12 characters.",
        );
      const passwordHash = userId
        ? null
        : await hashPassword(req.body.password!);
      const result = await transaction(async (db) => {
        const r = await db.query(
          "SELECT * FROM invitations WHERE token_hash=$1 AND accepted_at IS NULL AND expires_at>now() FOR UPDATE",
          [digest(req.body.token)],
        );
        if (!r.rowCount)
          throw apiError(
            409,
            "INVITATION_USED",
            "The invitation is no longer available.",
          );
        const invitation = r.rows[0];
        await db.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [
          invitation.organization_id,
        ]);
        const inviter = await db.query(
          "SELECT 1 FROM memberships WHERE organization_id=$1 AND user_id=$2 AND role='admin'",
          [invitation.organization_id, invitation.created_by],
        );
        if (!inviter.rowCount)
          throw apiError(
            403,
            "INVITATION_REVOKED",
            "The invitation creator no longer administers this organization.",
          );
        if (!userId) {
          userId = randomUUID();
          const created = await db.query(
            "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4) ON CONFLICT(email) DO NOTHING RETURNING id",
            [userId, invitation.email, req.body.name!.trim(), passwordHash],
          );
          if (!created.rowCount)
            throw apiError(
              409,
              "ACCOUNT_EXISTS",
              "This account already exists. Sign in and accept the invitation.",
            );
        }
        // Recheck the authenticated cookie after waiting on invitation/organization locks.
        // MFA activation and password recovery revoke it under this same user lock.
        await db.query(
          "SELECT id FROM dashboard_users WHERE id=$1 FOR UPDATE",
          [userId],
        );
        if (
          verifiedTokenHash &&
          !(
            await db.query(
              "SELECT 1 FROM dashboard_sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>clock_timestamp()",
              [verifiedTokenHash, userId],
            )
          ).rowCount
        )
          throw apiError(
            401,
            "SESSION_REQUIRED",
            "Your session has expired. Sign in again.",
          );
        // Invitations grant membership once, never silently replace an existing member's role.
        await db.query(
          "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
          [invitation.organization_id, userId, invitation.role],
        );
        await db.query("UPDATE invitations SET accepted_at=now() WHERE id=$1", [
          invitation.id,
        ]);
        return {
          csrf: await createSession(userId, reply, db),
          organizationId: invitation.organization_id,
        };
      });
      return result;
    },
  );
}
