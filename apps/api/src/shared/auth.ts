import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { authorizeEnvironment } from "../modules/identity/session.js";
import { pool } from "../../../../packages/core/infrastructure/db.js";
declare module "fastify" {
  interface FastifyRequest {
    tenantId: string;
  }
}
export async function authenticate(request: FastifyRequest) {
  const token = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) {
    const environment = request.headers["x-environment-id"];
    if (typeof environment !== "string")
      throw apiError(401, "UNAUTHORIZED", "Sign in or provide an API key.");
    const isPreview =
      request.method === "POST" &&
      /^\/v1\/assets\/[0-9a-f-]+\/playback(?:\?|$)/.test(request.url);
    await authorizeEnvironment(
      request,
      environment,
      ["GET", "HEAD"].includes(request.method) || isPreview ? "read" : "write",
    );
    return;
  }
  const result = await pool.query(
    "SELECT tenant_id FROM api_keys WHERE key_hash=$1",
    [createHash("sha256").update(token).digest("hex")],
  );
  if (!result.rowCount)
    throw Object.assign(new Error("Invalid API key."), {
      statusCode: 401,
      code: "UNAUTHORIZED",
    });
  request.tenantId = result.rows[0].tenant_id;
}
export function apiError(statusCode: number, code: string, message: string) {
  return Object.assign(new Error(message), { statusCode, code });
}
