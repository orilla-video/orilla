import { imageClaims } from "../../../../../packages/media/processing/images.js";
import {
  restrictionAllows,
  type RestrictionSettings,
  type PlaybackHeaders,
} from "../../../../../packages/core/identity/restrictions.js";
import { resolveEmbedContext } from "../../../../../packages/core/assets/embed-context.js";
import { languageTag } from "../../../../../packages/core/assets/language.js";
import {
  parsePlaybackModifiers,
  playbackModifierKeys,
} from "../../../../../packages/core/assets/playback-modifiers.js";
import { generateKeyPair } from "node:crypto";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { decodeJwt, importSPKI, jwtVerify } from "jose";
import type { FastifyInstance } from "fastify";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import {
  idParams,
  pagination,
  paging,
  unixTime,
  type Page,
} from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";
const generate = promisify(generateKeyPair);
export async function verifyPlaybackToken(
  token: string,
  tenant: string,
  playbackId: string,
  audience: "v" | "t" | "g" | "s",
  headers: PlaybackHeaders = {},
  embedContext?: string,
) {
  try {
    const untrusted = decodeJwt(token);
    if (typeof untrusted.kid !== "string" || untrusted.kid.length > 128)
      throw new Error("kid");
    const result = await pool.query(
      "SELECT public_key FROM signing_keys WHERE id=$1 AND tenant_id=$2",
      [untrusted.kid, tenant],
    );
    if (!result.rowCount) throw new Error("key");
    const { payload } = await jwtVerify(
      token,
      await importSPKI(result.rows[0].public_key, "RS256"),
      {
        algorithms: ["RS256"],
        audience,
        subject: playbackId,
        requiredClaims: ["exp", "sub", "aud", "kid"],
      },
    );
    if (typeof payload.exp !== "number") throw new Error("expiry");
    if (
      Object.keys(payload).some(
        (key) =>
          ![
            "kid",
            "sub",
            "aud",
            "exp",
            "iat",
            "nbf",
            "playback_restriction_id",
            ...(audience === "v"
              ? ["default_subtitles_lang", ...playbackModifierKeys]
              : imageClaims[audience]),
          ].includes(key),
      )
    )
      throw new Error("Unsupported playback restriction");
    let subtitleLanguage: string | undefined;
    const restrictionId = payload.playback_restriction_id;
    if (
      restrictionId !== undefined &&
      (typeof restrictionId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(restrictionId))
    )
      throw new Error("Invalid restriction claim");
    const contextHeaders = embedContext
      ? await resolveEmbedContext(
          embedContext,
          tenant,
          playbackId,
          token,
          headers,
        )
      : headers;
    if (typeof restrictionId === "string") {
      const rule = (
        await pool.query<RestrictionSettings>(
          "SELECT referrer,user_agent FROM playback_restrictions WHERE id=$1 AND tenant_id=$2",
          [restrictionId, tenant],
        )
      ).rows[0];
      if (!rule || !restrictionAllows(rule, contextHeaders))
        throw apiError(403, "forbidden", "Playback restriction denied.");
    }
    if (payload.default_subtitles_lang !== undefined) {
      if (audience !== "v") throw new Error("Invalid subtitle language");
      subtitleLanguage = languageTag(payload.default_subtitles_lang);
    }
    return {
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      playbackModifiers:
        audience === "v" ? parsePlaybackModifiers(payload) : undefined,
      subtitleLanguage,
      restrictionId:
        typeof restrictionId === "string" ? restrictionId : undefined,
      imageOptions: Object.fromEntries(
        Object.entries(payload).filter(
          ([key]) =>
            ![
              "kid",
              "sub",
              "aud",
              "exp",
              "iat",
              "nbf",
              "playback_restriction_id",
            ].includes(key),
        ),
      ),
    };
  } catch (error) {
    if ((error as { statusCode?: number })?.statusCode === 403)
      throw apiError(403, "forbidden", "Playback restriction denied.");
    throw apiError(401, "unauthorized", "Invalid or expired playback token.");
  }
}
export async function compatibleSigningRoutes(app: FastifyInstance) {
  for (const base of ["/system/v1/signing-keys", "/video/v1/signing-keys"]) {
    app.post(
      base,
      {
        schema: {
          tags: ["Compatible Signing"],
          deprecated: base.startsWith("/video/"),
        },
      },
      async (req, reply) => {
        const pair = await generate("rsa", {
          modulusLength: 2048,
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        const id = randomBytes(24).toString("base64url");
        const row = await pool.query(
          "INSERT INTO signing_keys(id,tenant_id,public_key) VALUES($1,$2,$3) RETURNING created_at",
          [id, req.tenantId, pair.publicKey],
        );
        return reply
          .header("Cache-Control", "no-store")
          .code(201)
          .send({
            data: {
              id,
              created_at: unixTime(row.rows[0].created_at),
              private_key: Buffer.from(pair.privateKey).toString("base64"),
            },
          });
      },
    );
    app.get<{ Querystring: Page }>(
      base,
      {
        schema: {
          querystring: pagination,
          tags: ["Compatible Signing"],
          deprecated: base.startsWith("/video/"),
        },
      },
      async (req) => {
        const { limit, offset } = paging(req.query);
        const result = await pool.query(
          "SELECT id,created_at FROM signing_keys WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",
          [req.tenantId, limit, offset],
        );
        return {
          data: result.rows.map((r) => ({
            id: r.id,
            created_at: unixTime(r.created_at),
          })),
        };
      },
    );
    app.get<{ Params: { id: string } }>(
      `${base}/:id`,
      {
        schema: {
          params: idParams,
          tags: ["Compatible Signing"],
          deprecated: base.startsWith("/video/"),
        },
      },
      async (req) => {
        const result = await pool.query(
          "SELECT id,created_at FROM signing_keys WHERE id=$1 AND tenant_id=$2",
          [req.params.id, req.tenantId],
        );
        if (!result.rowCount)
          throw apiError(404, "not_found", "Signing key not found.");
        return {
          data: {
            id: result.rows[0].id,
            created_at: unixTime(result.rows[0].created_at),
          },
        };
      },
    );
    app.delete<{ Params: { id: string } }>(
      `${base}/:id`,
      {
        schema: {
          params: idParams,
          tags: ["Compatible Signing"],
          deprecated: base.startsWith("/video/"),
        },
      },
      async (req, reply) => {
        const result = await pool.query(
          "DELETE FROM signing_keys WHERE id=$1 AND tenant_id=$2",
          [req.params.id, req.tenantId],
        );
        if (!result.rowCount)
          throw apiError(404, "not_found", "Signing key not found.");
        return reply.code(204).send();
      },
    );
  }
}
