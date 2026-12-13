import type { FastifyInstance } from "fastify";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
export async function compatibleSystemRoutes(app: FastifyInstance) {
  app.get(
    "/system/v1/whoami",
    { schema: { tags: ["Compatible System"] } },
    async (req) => {
      const row = (
        await pool.query(
          `SELECT t.id,t.name AS tenant_name,e.name AS environment_name,e.type,o.id AS organization_id,o.name AS organization_name
   FROM tenants t LEFT JOIN environments e ON e.id=t.id LEFT JOIN organizations o ON o.id=e.organization_id WHERE t.id=$1`,
          [req.tenantId],
        )
      ).rows[0];
      return {
        data: {
          access_token_name: req.compatibleToken.name,
          permissions: req.compatibleToken.scopes,
          environment_id: row.id,
          environment_name: row.environment_name ?? row.tenant_name,
          environment_type: row.type ?? "production",
          organization_id: row.organization_id ?? "",
          organization_name: row.organization_name ?? "",
        },
      };
    },
  );
}
