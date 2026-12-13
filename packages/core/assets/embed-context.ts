import { createHash } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { config } from "../infrastructure/config.js";
import {
  referrerOrigin,
  type PlaybackHeaders,
} from "../identity/restrictions.js";
const key = new TextEncoder().encode(config.signingSecret);
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const originDenied = () =>
  Object.assign(new Error("Invalid embed origin."), { statusCode: 403 });
/** A delegation of a server-validated parent request, never an unsigned referrer override. */
export async function mintEmbedContext(input: {
  tenantId: string;
  playbackId: string;
  tokens: string[];
  referer?: string;
  userAgent?: string;
  expiresAt: string;
}) {
  const parent = input.referer ? referrerOrigin(input.referer) : undefined;
  if (input.referer?.trim() && !parent)
    throw new Error("Invalid parent origin.");
  return new SignJWT({
    tenantId: input.tenantId,
    playbackId: input.playbackId,
    tokenDigests: [...new Set(input.tokens.map(digest))],
    parentReferer: parent ? parent + "/" : null,
    userAgentDigest: digest(input.userAgent ?? ""),
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setAudience("orilla-embed-context")
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.parse(input.expiresAt) / 1000))
    .sign(key);
}
export async function resolveEmbedContext(
  context: string,
  tenant: string,
  playbackId: string,
  token: string,
  headers: PlaybackHeaders,
): Promise<PlaybackHeaders> {
  if (context.length > 4096) throw new Error("Invalid embed context.");
  const { payload } = await jwtVerify(context, key, {
    algorithms: ["HS256"],
    audience: "orilla-embed-context",
    requiredClaims: [
      "exp",
      "tenantId",
      "playbackId",
      "tokenDigests",
      "userAgentDigest",
      "parentReferer",
    ],
  });
  if (
    payload.tenantId !== tenant ||
    payload.playbackId !== playbackId ||
    !Array.isArray(payload.tokenDigests) ||
    !payload.tokenDigests.includes(digest(token)) ||
    !(
      payload.parentReferer === null ||
      typeof payload.parentReferer === "string"
    )
  )
    throw new Error("Invalid embed scope.");
  if (
    typeof headers["user-agent"] !== "string" &&
    headers["user-agent"] !== undefined
  )
    throw originDenied();
  if (
    payload.userAgentDigest !== digest(headers["user-agent"] ?? "") ||
    !headers.referer ||
    referrerOrigin(headers.referer) !== new URL(config.publicUrl).origin
  )
    throw originDenied();
  return {
    referer: payload.parentReferer === null ? undefined : payload.parentReferer,
    "user-agent": headers["user-agent"],
  };
}
