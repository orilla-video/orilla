import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";

/** mux-embed accepts a host, uses HTTPS, and makes an HTTP exception for localhost only. */
export function collectionDomain(): string {
  const url = new URL(config.publicUrl);
  if (["127.0.0.1", "[::1]"].includes(url.hostname)) url.hostname = "localhost";
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && url.hostname === "localhost"))
  )
    throw apiError(
      409,
      "collector_configuration",
      "Set PUBLIC_URL to an HTTPS URL without a path prefix to enable analytics.",
    );
  return url.host;
}
/** Match the pinned SDK's localhost HTTP exception when declaring browser policy. */
export function collectionOrigin(): string {
  const domain = collectionDomain();
  return new URL(
    (/localhost(?::\d+)?$/i.test(domain) ? "http://" : "https://") + domain,
  ).origin;
}

const present = (row: Record<string, unknown>) => ({
  id: row.id,
  name: row.name,
  collection_key: row.collection_key,
  publishable: true,
  collection_domain: collectionDomain(),
  created_at: row.created_at,
  revoked_at: row.revoked_at,
});

export async function dataKeyRoutes(app: FastifyInstance) {
  for (const prefix of ["/v1/data", "/data/v1"]) {
    app.get(prefix + "/collection-keys", async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const rows = await pool.query(
        "SELECT * FROM data_collection_keys WHERE tenant_id=$1 ORDER BY created_at,id",
        [req.tenantId],
      );
      return { data: rows.rows.map(present) };
    });
    app.post(prefix + "/collection-keys", async (req, reply) => {
      const body = req.body as Record<string, unknown> | null;
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "name") ||
        typeof body.name !== "string" ||
        !body.name.trim() ||
        body.name.length > 120 ||
        /[\u0000-\u001f\u007f]/.test(body.name)
      )
        throw apiError(
          400,
          "invalid_parameters",
          "Enter a name with up to 120 characters.",
        );
      collectionDomain();
      const row = await transaction(async (db) => {
        await db.query("SELECT id FROM tenants WHERE id=$1 FOR UPDATE", [
          req.tenantId,
        ]);
        const count = await db.query(
          "SELECT count(*)::int AS n FROM data_collection_keys WHERE tenant_id=$1 AND revoked_at IS NULL",
          [req.tenantId],
        );
        if (count.rows[0].n >= 10)
          throw apiError(
            409,
            "key_limit",
            "The environment already has ten active keys.",
          );
        return (
          await db.query(
            "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,$4) RETURNING *",
            [
              randomUUID(),
              req.tenantId,
              "orilla_data_" + randomBytes(24).toString("base64url"),
              body.name!.toString().trim(),
            ],
          )
        ).rows[0];
      });
      return reply
        .code(201)
        .header("Cache-Control", "no-store")
        .send({ data: present(row) });
    });
    app.delete<{ Params: { id: string } }>(
      prefix + "/collection-keys/:id",
      async (req, reply) => {
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            req.params.id,
          )
        )
          throw apiError(404, "not_found", "Key not found.");
        // UPDATE conflicts with the collector's FOR SHARE: revocation cannot pass an in-flight append.
        const result = await pool.query(
          "UPDATE data_collection_keys SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1 AND tenant_id=$2",
          [req.params.id, req.tenantId],
        );
        if (!result.rowCount)
          throw apiError(404, "not_found", "Key not found.");
        return reply.code(204).send();
      },
    );
  }
}
