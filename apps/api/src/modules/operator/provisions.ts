import type { PoolClient } from "pg";
import type { FastifyInstance } from "fastify";
import type {
  OperatorProvision,
  OperatorAllocation,
} from "../../../../../packages/contracts/operator.js";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { provisionEnvironment } from "../../../../../packages/core/workspace/operator-provisioning.js";
import {
  applyAllocation,
  limitsFromRow,
  operatorAudit,
} from "../../../../../packages/core/workspace/operator-allocations.js";
import { operatorError } from "../../../../../packages/core/workspace/operator-credentials.js";
import { operatorIdentity } from "./routes.js";
const limitsSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "max_assets",
    "max_active_ingests",
    "max_source_bytes",
    "max_derived_bytes",
  ],
  properties: Object.fromEntries(
    Object.entries({
      max_assets: 1_000_000_000,
      max_active_ingests: 1_000_000,
      max_source_bytes: Number.MAX_SAFE_INTEGER,
      max_derived_bytes: Number.MAX_SAFE_INTEGER,
    }).map(([k, max]) => [
      k,
      { type: ["integer", "null"], minimum: 0, maximum: max },
    ]),
  ),
};
const uuid = { type: "string", format: "uuid" };
const name = { type: "string", minLength: 1, maxLength: 120, pattern: "\\S" };
async function operatorMutation<T>(
  id: string,
  target: string,
  action: string,
  revision: number,
  run: (db: PoolClient) => Promise<T>,
): Promise<T> {
  try {
    return await transaction(run);
  } catch (error) {
    try {
      await transaction((db) =>
        operatorAudit(db, id, target, action, revision, "failed"),
      );
    } catch {
      console.error("Operator failure audit unavailable.");
    }
    throw error;
  }
}
export async function operatorProvisionRoutes(app: FastifyInstance) {
  app.addHook("onRequest", async (req) => {
    await operatorIdentity(
      req,
      req.method === "POST" ? "provision" : "allocation",
    );
  });
  app.post<{ Body: OperatorProvision }>(
    "/operator/v1/provisions",
    {
      bodyLimit: 16384,
      schema: {
        hide: true,
        body: {
          type: "object",
          additionalProperties: false,
          required: [
            "request_id",
            "organization_name",
            "environment_name",
            "owner_user_id",
            "limits",
          ],
          properties: {
            request_id: uuid,
            organization_name: name,
            environment_name: name,
            owner_user_id: uuid,
            limits: limitsSchema,
          },
        },
      },
    },
    async (req, reply) => {
      const id = await operatorIdentity(req, "provision");
      const data = await operatorMutation(
        id,
        req.body.request_id,
        "provision",
        1,
        (db) => provisionEnvironment(db, id, req.body),
      );
      return reply.header("Cache-Control", "no-store").code(201).send({ data });
    },
  );
  const path = "/operator/v1/environments/:environmentId/allocation";
  const params = {
    type: "object",
    required: ["environmentId"],
    properties: { environmentId: uuid },
  };
  app.get<{ Params: { environmentId: string } }>(
    path,
    { schema: { hide: true, params } },
    async (req, reply) => {
      await operatorIdentity(req, "allocation");
      const r = await pool.query(
        "SELECT q.*,a.revision FROM environment_quotas q LEFT JOIN operator_allocations a ON a.tenant_id=q.tenant_id WHERE q.tenant_id=$1",
        [req.params.environmentId],
      );
      if (!r.rowCount)
        throw operatorError(404, "NOT_FOUND", "Environment not found.");
      return reply.header("Cache-Control", "no-store").send({
        data: {
          revision: Number(r.rows[0].revision ?? 0),
          limits: limitsFromRow(r.rows[0]),
        },
      });
    },
  );
  app.put<{ Params: { environmentId: string }; Body: OperatorAllocation }>(
    path,
    {
      bodyLimit: 16384,
      schema: {
        hide: true,
        params,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["revision", "limits"],
          properties: {
            revision: {
              type: "integer",
              minimum: 1,
              maximum: Number.MAX_SAFE_INTEGER,
            },
            limits: limitsSchema,
          },
        },
      },
    },
    async (req, reply) => {
      const id = await operatorIdentity(req, "allocation");
      return reply.header("Cache-Control", "no-store").send({
        data: await operatorMutation(
          id,
          req.params.environmentId,
          "allocate",
          req.body.revision,
          (db) => applyAllocation(db, id, req.params.environmentId, req.body),
        ),
      });
    },
  );
}
