import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import {
  authenticateOperator,
  operatorError,
} from "../../../../../packages/core/workspace/operator-credentials.js";
export async function operatorIdentity(
  req: FastifyRequest,
  scope: "provision" | "allocation",
) {
  if (config.administrationMode !== "managed")
    throw operatorError(404, "NOT_FOUND", "Not found.");
  const token =
    req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1] ?? "";
  return authenticateOperator(
    token,
    String(req.headers["x-orilla-installation-id"] ?? ""),
    scope,
  );
}
export async function operatorRoutes(app: FastifyInstance) {
  app.addHook("onRequest", async (req) => {
    await operatorIdentity(req, "provision");
  });
  app.get(
    "/operator/v1/capabilities",
    { schema: { hide: true } },
    async (req, reply) => {
      await operatorIdentity(req, "provision");
      reply.header("Cache-Control", "no-store");
      return {
        data: {
          installation_id: config.installationId,
          mode: config.administrationMode,
          operator_api_version: 1,
          source_commit: config.sourceCommit,
        },
      };
    },
  );
}
