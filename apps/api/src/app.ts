import { operatorProvisionRoutes } from "./modules/operator/provisions.js";
import { operatorRoutes } from "./modules/operator/routes.js";
import { playbackRoutePlugins } from "./modules/playback/routes.js";
import { tracksRoutePlugins } from "./modules/tracks/routes.js";
import { uploadsRoutePlugins } from "./modules/uploads/routes.js";
import { renditionsRoutePlugins } from "./modules/renditions/routes.js";
import { assetsRoutePlugins } from "./modules/assets/routes.js";
import { compatibilityRoutePlugins } from "./modules/compatibility/routes.js";
import { workspaceRoutePlugins } from "./modules/workspace/routes.js";
import { identityRoutePlugins } from "./modules/identity/routes.js";
import { analyticsRoutePlugins } from "./modules/analytics/routes.js";
import { usageRoutePlugins } from "./modules/usage/routes.js";
import { authenticateCompatible } from "./modules/compatibility/auth.js";
import { uploadCors } from "./modules/compatibility/uploads.js";
import Fastify, { type FastifyError, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import {
  config,
  trustProxy,
} from "../../../packages/core/infrastructure/config.js";
import { pool } from "../../../packages/core/infrastructure/db.js";
import { s3 } from "../../../packages/core/infrastructure/storage.js";
import { HeadBucketCommand } from "@aws-sdk/client-s3";
import { createReadinessProbe } from "../../../packages/core/infrastructure/readiness.js";
import { authenticate } from "./shared/auth.js";
export async function buildApp() {
  const app = Fastify({
    logger: false,
    trustProxy,
    bodyLimit: 1024 ** 2,
    // Route the full128-unit opaque ID contract; handlers enforce semantic bounds.
    routerOptions: { maxParamLength: 256 },
    exposeHeadRoutes: false,
    ajv: { customOptions: { removeAdditional: false } },
  });
  await app.register(cors, () => async (req: FastifyRequest) => ({
    origin: req.url.startsWith("/upload/")
      ? await uploadCors(req)
      : /^\/(stream|image|playback)\//.test(req.url) ||
          /^\/(?:\?|$)/.test(req.url)
        ? "*"
        : config.webOrigins,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    exposedHeaders: ["Range", "Content-Range", "Accept-Ranges", "Retry-After"],
  }));
  await app.register(swagger, {
    openapi: {
      info: { title: "Orilla Video API", version: "0.1.0" },
      components: {
        securitySchemes: {
          apiKey: { type: "http", scheme: "bearer" },
          muxToken: { type: "http", scheme: "basic" },
          dashboardSession: {
            type: "apiKey",
            in: "cookie",
            name: "orilla_session",
          },
        },
      },
      security: [{ apiKey: [] }],
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });
  app.setErrorHandler((unknownError, req, reply) => {
    let error = unknownError as FastifyError;
    if (
      ["P7501", "P7502", "P7503", "P7504", "P7505"].includes(error.code ?? "")
    )
      error = Object.assign(new Error(error.message), {
        code:
          error.code === "P7501"
            ? "ENVIRONMENT_VIDEO_LIMIT"
            : error.code === "P7502"
              ? "ENVIRONMENT_INGEST_LIMIT"
              : error.code === "P7503"
                ? "ENVIRONMENT_SOURCE_LIMIT"
                : error.code === "P7504"
                  ? "ENVIRONMENT_DERIVED_LIMIT"
                  : "ENVIRONMENT_DERIVED_INVENTORY_PENDING",
        statusCode: 409,
      }) as FastifyError;
    const status =
      error.statusCode && error.statusCode < 600 ? error.statusCode : 500;
    if (status === 429) reply.header("Retry-After", "5");
    if (status >= 500)
      console.error("API operation failed", {
        requestId: req.id,
        code: error.code ?? "INTERNAL",
      });
    if (
      req.url.startsWith("/video/") ||
      req.url.startsWith("/system/") ||
      req.url.startsWith("/data/") ||
      req.url.startsWith("/upload/")
    ) {
      if (status === 401)
        reply.header("WWW-Authenticate", 'Basic realm="Orilla API"');
      return reply.code(status).send({
        error: {
          type: error.validation
            ? "invalid_parameters"
            : status >= 500
              ? "internal_error"
              : (error.code ?? "invalid_parameters"),
          messages: [status >= 500 ? "Operation failed." : error.message],
        },
      });
    }
    reply.code(status).send({
      code: error.validation ? "VALIDATION_ERROR" : (error.code ?? "INTERNAL"),
      message:
        status >= 500 ? "The operation could not be completed." : error.message,
      requestId: req.id,
    });
  });
  app.addHook("onRequest", async (req, reply) => {
    if (/^\/(?:v1\/data|data\/v1)\//.test(req.url))
      reply.header("Cache-Control", "no-store");
    if (req.url.startsWith("/v1/")) await authenticate(req);
    if (
      req.url.startsWith("/video/v1/") ||
      req.url.startsWith("/system/v1/") ||
      req.url.startsWith("/data/v1/")
    ) {
      await authenticateCompatible(req);
      reply.header("Cache-Control", "no-store");
    }
  });
  app.addHook("onRoute", (options) => {
    if (
      options.url.startsWith("/video/") ||
      options.url.startsWith("/system/") ||
      options.url.startsWith("/data/")
    )
      options.schema = { ...options.schema, security: [{ muxToken: [] }] };
  });
  app.get("/health/live", { schema: { security: [] } }, async () => ({
    status: "ok",
  }));
  const readiness = createReadinessProbe({
    database: pool,
    headBucket: (signal) =>
      s3.send(new HeadBucketCommand({ Bucket: config.bucket }), {
        abortSignal: signal,
      }),
  });
  app.addHook("preClose", async () => {
    readiness.close();
  });
  app.get(
    "/health/ready",
    { schema: { security: [] } },
    async (_req, reply) => {
      reply.header("Cache-Control", "no-store");
      return (await readiness.check())
        ? { status: "ok" }
        : reply.code(503).send({ status: "unavailable" });
    },
  );
  app.get("/openapi.json", { schema: { hide: true } }, async () =>
    app.swagger(),
  );
  for (const routes of [
    operatorRoutes,
    operatorProvisionRoutes,
    ...playbackRoutePlugins,
    ...tracksRoutePlugins,
    ...uploadsRoutePlugins,
    ...renditionsRoutePlugins,
    ...assetsRoutePlugins,
    ...compatibilityRoutePlugins,
    ...identityRoutePlugins,
    ...workspaceRoutePlugins,
    ...analyticsRoutePlugins,
    ...usageRoutePlugins,
  ]) {
    await app.register(routes);
  }
  return app;
}
