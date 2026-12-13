import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";
declare module "fastify" {
  interface FastifyRequest {
    compatibleToken: { id: string; name: string; scopes: string[] };
  }
}
export const hashSecret = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");
export async function authenticateCompatible(req: FastifyRequest) {
  const raw = req.headers.authorization?.match(
    /^Basic ([A-Za-z0-9+/]+=*)$/i,
  )?.[1];
  const credential = raw ? Buffer.from(raw, "base64").toString("utf8") : "";
  const colon = credential.indexOf(":");
  const id = colon > 0 ? credential.slice(0, colon) : "",
    secret = colon > 0 ? credential.slice(colon + 1) : "";
  const result = await pool.query(
    "SELECT tenant_id,secret_hash,scopes,name FROM access_tokens WHERE id=$1 AND revoked_at IS NULL",
    [id],
  );
  const token = result.rows[0];
  const expected = token?.secret_hash ?? "0".repeat(64);
  if (
    !secret ||
    !token ||
    !timingSafeEqual(
      Buffer.from(expected, "hex"),
      Buffer.from(hashSecret(secret), "hex"),
    )
  )
    throw apiError(401, "unauthorized", "Invalid token ID or secret.");
  const product = req.url.startsWith("/data/")
    ? "data"
    : req.url.startsWith("/video/")
      ? "video"
      : "system";
  const write = !["GET", "HEAD", "OPTIONS"].includes(req.method);
  const identity =
    req.method === "GET" && req.routeOptions.url === "/system/v1/whoami";
  if (
    !identity &&
    !token.scopes.includes(`${product}:${write ? "write" : "read"}`)
  )
    throw apiError(
      403,
      "forbidden",
      "Token scope does not permit this operation.",
    );
  req.tenantId = token.tenant_id;
  req.compatibleToken = { id, name: token.name, scopes: token.scopes };
}
