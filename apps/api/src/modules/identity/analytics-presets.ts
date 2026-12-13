import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import {
  validAnalyticsConfig,
  canonicalAnalyticsConfig,
  type AnalyticsPresetConfig,
} from "../../../../../packages/data/src/dashboard-presets.js";
import { apiError } from "../../shared/auth.js";
import { authorizeEnvironment } from "./session.js";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Row = {
  id: string;
  environment_id: string;
  owner_id: string;
  name: string;
  visibility: "personal" | "team";
  config: AnalyticsPresetConfig;
  version: number;
  creation_hash: string;
  last_write_hash: string | null;
  last_writer_id: string | null;
};
type Params = { environmentId: string; id: string };
const invalid = () =>
  apiError(400, "INVALID_PRESET", "Check the saved view fields.");
const conflict = () =>
  apiError(
    409,
    "PRESET_CONFLICT",
    "The view has changed. Refresh your views before editing it.",
  );
function object(value: unknown, keys: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
  )
    throw invalid();
  return value as Record<string, unknown>;
}
function body(value: unknown, creating: boolean) {
  const v = object(
    value,
    creating
      ? ["id", "name", "visibility", "config"]
      : ["version", "name", "visibility", "config"],
  );
  if (
    typeof v.name !== "string" ||
    !v.name.trim() ||
    v.name.trim().length > 80 ||
    /[\u0000-\u001f\u007f]/.test(v.name) ||
    !["personal", "team"].includes(v.visibility as string) ||
    !validAnalyticsConfig(v.config)
  )
    throw invalid();
  if (
    creating
      ? typeof v.id !== "string" || !uuid.test(v.id)
      : !Number.isSafeInteger(v.version) || Number(v.version) < 1
  )
    throw invalid();
  const config = v.config;
  // Canonical field order makes replay independent of JSON object key order.
  return {
    id: creating ? (v.id as string).toLowerCase() : undefined,
    version: creating ? undefined : (v.version as number),
    name: v.name.trim(),
    visibility: v.visibility as "personal" | "team",
    config: canonicalAnalyticsConfig(config),
  };
}
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const visible = (row: Row, user: string) =>
  row.visibility === "team" || row.owner_id === user;
const describe = (row: Row, user: string, role: string) => ({
  id: row.id,
  name: row.name,
  visibility: row.visibility,
  config: row.config,
  version: row.version,
  mine: row.owner_id === user,
  editable:
    row.visibility === "personal" ? row.owner_id === user : role !== "viewer",
});
function writeAllowed(
  row: Row,
  user: string,
  role: string,
  next: Row["visibility"],
) {
  if (!visible(row, user))
    throw apiError(404, "NOT_FOUND", "Vista no encontrada.");
  if ((row.visibility === "team" || next === "team") && role === "viewer")
    throw apiError(
      403,
      "FORBIDDEN",
      "Your role does not allow editing shared views.",
    );
  if (next !== row.visibility && row.owner_id !== user)
    throw apiError(
      403,
      "FORBIDDEN",
      "Only the creator can change privacy settings.",
    );
}
export async function analyticsPresetRoutes(app: FastifyInstance) {
  const base = "/dashboard/environments/:environmentId/analytics-presets";
  const options = {
    schema: {
      tags: ["dashboard"],
      security: [{ dashboardSession: [] }],
      description:
        "Panel session only. Mutations require an allowed Origin and X-CSRF-Token.",
    },
  };
  app.get<{ Params: Params }>(base, options, async (req, reply) => {
    const { session, environment } = await authorizeEnvironment(
      req,
      req.params.environmentId,
    );
    reply.header("Cache-Control", "no-store");
    const data = (
      await pool.query<Row>(
        "SELECT * FROM analytics_presets WHERE environment_id=$1 AND (visibility='team' OR owner_id=$2) ORDER BY lower(name),id",
        [environment.id, session.id],
      )
    ).rows;
    const p = (
      await pool.query(
        "SELECT time_zone,active_preset_id,version FROM analytics_preferences WHERE user_id=$1 AND environment_id=$2",
        [session.id, environment.id],
      )
    ).rows[0] ?? { time_zone: "local", active_preset_id: null, version: 0 };
    return {
      data: data.map((r) => describe(r, session.id, environment.role)),
      preference: {
        ...p,
        active_preset_id: data.some((r) => r.id === p.active_preset_id)
          ? p.active_preset_id
          : null,
      },
    };
  });
  app.post<{ Params: Params }>(base, options, async (req, reply) => {
    const { session, environment } = await authorizeEnvironment(
        req,
        req.params.environmentId,
      ),
      v = body(req.body, true),
      requestHash = hash([v.name, v.visibility, v.config]);
    if (v.visibility === "team" && environment.role === "viewer")
      throw apiError(
        403,
        "FORBIDDEN",
        "Your role does not allow sharing views.",
      );
    const result = await transaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        "analytics-presets:" + environment.id,
      ]);
      const existing = (
        await db.query<Row>("SELECT * FROM analytics_presets WHERE id=$1", [
          v.id,
        ])
      ).rows[0];
      if (existing) {
        if (
          existing.environment_id !== environment.id ||
          existing.owner_id !== session.id ||
          existing.creation_hash !== requestHash
        )
          throw conflict();
        return { row: existing, created: false };
      }
      const n = (
        await db.query(
          "SELECT count(*)::int AS n FROM analytics_presets WHERE environment_id=$1 AND visibility=$2 AND ($2='team' OR owner_id=$3)",
          [environment.id, v.visibility, session.id],
        )
      ).rows[0].n;
      if (n >= (v.visibility === "team" ? 50 : 100))
        throw apiError(
          429,
          "PRESET_LIMIT",
          "The saved view limit has been reached.",
        );
      const row = (
        await db.query<Row>(
          "INSERT INTO analytics_presets(id,environment_id,owner_id,name,visibility,config,creation_hash) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
          [
            v.id,
            environment.id,
            session.id,
            v.name,
            v.visibility,
            JSON.stringify(v.config),
            requestHash,
          ],
        )
      ).rows[0];
      return { row, created: true };
    });
    return reply
      .code(result.created ? 201 : 200)
      .send(describe(result.row, session.id, environment.role));
  });
  app.put<{ Params: Params }>(base + "/:id", options, async (req) => {
    const { session, environment } = await authorizeEnvironment(
        req,
        req.params.environmentId,
      ),
      v = body(req.body, false);
    if (!uuid.test(req.params.id))
      throw apiError(404, "NOT_FOUND", "Vista no encontrada.");
    const requestHash = hash([v.name, v.visibility, v.config]);
    const row = await transaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        "analytics-presets:" + environment.id,
      ]);
      const old = (
        await db.query<Row>(
          "SELECT * FROM analytics_presets WHERE id=$1 AND environment_id=$2 FOR UPDATE",
          [req.params.id, environment.id],
        )
      ).rows[0];
      if (!old) throw apiError(404, "NOT_FOUND", "Vista no encontrada.");
      writeAllowed(old, session.id, environment.role, v.visibility);
      if (old.version !== v.version) {
        if (
          old.version === v.version! + 1 &&
          old.last_write_hash === requestHash &&
          old.last_writer_id === session.id
        )
          return old;
        throw conflict();
      }
      if (old.config.version === 2 && v.config.version === 1)
        throw apiError(
          400,
          "PRESET_REQUIRES_REFRESH",
          "This view includes panel queries. Reload the console before editing it.",
        );
      if (old.visibility !== v.visibility) {
        const n = (
          await db.query(
            "SELECT count(*)::int AS n FROM analytics_presets WHERE environment_id=$1 AND visibility=$2 AND ($2='team' OR owner_id=$3)",
            [environment.id, v.visibility, session.id],
          )
        ).rows[0].n;
        if (n >= (v.visibility === "team" ? 50 : 100))
          throw apiError(
            429,
            "PRESET_LIMIT",
            "The saved view limit has been reached.",
          );
      }
      if (old.visibility === "team" && v.visibility === "personal")
        await db.query(
          "UPDATE analytics_preferences SET active_preset_id=NULL,version=version+1 WHERE active_preset_id=$1 AND user_id<>$2",
          [old.id, old.owner_id],
        );
      return (
        await db.query<Row>(
          "UPDATE analytics_presets SET name=$2,visibility=$3,config=$4,version=version+1,last_write_hash=$5,last_writer_id=$6,updated_at=now() WHERE id=$1 RETURNING *",
          [
            old.id,
            v.name,
            v.visibility,
            JSON.stringify(v.config),
            requestHash,
            session.id,
          ],
        )
      ).rows[0];
    });
    return describe(row, session.id, environment.role);
  });
  app.delete<{ Params: Params }>(base + "/:id", options, async (req, reply) => {
    const { session, environment } = await authorizeEnvironment(
        req,
        req.params.environmentId,
      ),
      v = object(req.body, ["version"]);
    if (!Number.isSafeInteger(v.version) || Number(v.version) < 1)
      throw invalid();
    if (!uuid.test(req.params.id))
      throw apiError(404, "NOT_FOUND", "Vista no encontrada.");
    await transaction(async (db) => {
      const old = (
        await db.query<Row>(
          "SELECT * FROM analytics_presets WHERE id=$1 AND environment_id=$2 FOR UPDATE",
          [req.params.id, environment.id],
        )
      ).rows[0];
      if (!old) return;
      writeAllowed(old, session.id, environment.role, old.visibility);
      if (old.version !== v.version) throw conflict();
      await db.query("DELETE FROM analytics_presets WHERE id=$1", [old.id]);
    });
    return reply.code(204).send();
  });
  app.put<{ Params: Params }>(
    "/dashboard/environments/:environmentId/analytics-preferences",
    options,
    async (req) => {
      const { session, environment } = await authorizeEnvironment(
          req,
          req.params.environmentId,
        ),
        v = object(req.body, ["time_zone", "active_preset_id", "version"]);
      if (
        !["local", "UTC"].includes(v.time_zone as string) ||
        !Number.isSafeInteger(v.version) ||
        Number(v.version) < 0 ||
        (v.active_preset_id !== null &&
          (typeof v.active_preset_id !== "string" ||
            !uuid.test(v.active_preset_id)))
      )
        throw invalid();
      return transaction(async (db) => {
        await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          "analytics-pref:" + environment.id + ":" + session.id,
        ]);
        if (v.active_preset_id) {
          const active = (
            await db.query<Row>(
              "SELECT * FROM analytics_presets WHERE id=$1 AND environment_id=$2 FOR SHARE",
              [v.active_preset_id, environment.id],
            )
          ).rows[0];
          if (!active || !visible(active, session.id))
            throw apiError(404, "NOT_FOUND", "Vista no encontrada.");
        }
        const old = (
          await db.query(
            "SELECT time_zone,active_preset_id,version FROM analytics_preferences WHERE user_id=$1 AND environment_id=$2 FOR UPDATE",
            [session.id, environment.id],
          )
        ).rows[0] ?? { time_zone: "local", active_preset_id: null, version: 0 };
        if (old.version !== v.version) {
          if (
            old.version === Number(v.version) + 1 &&
            old.time_zone === v.time_zone &&
            old.active_preset_id === v.active_preset_id
          )
            return old;
          throw conflict();
        }
        return (
          await db.query(
            "INSERT INTO analytics_preferences(user_id,environment_id,time_zone,active_preset_id,version) VALUES($1,$2,$3,$4,1) ON CONFLICT(user_id,environment_id) DO UPDATE SET time_zone=excluded.time_zone,active_preset_id=excluded.active_preset_id,version=analytics_preferences.version+1 RETURNING time_zone,active_preset_id,version",
            [session.id, environment.id, v.time_zone, v.active_preset_id],
          )
        ).rows[0];
      });
    },
  );
}
