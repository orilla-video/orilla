import { randomUUID, createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { PoolClient, QueryResultRow } from "pg";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";
import {
  annotationInput,
  annotationQuery,
  annotationVersion,
  assertAnnotationDate,
} from "./annotation-contract.js";

function noQuery(url: string) {
  if (new URL(url, "http://local").searchParams.size)
    throw apiError(
      400,
      "invalid_parameters",
      "This annotation operation accepts no query parameters.",
    );
}
function present(row: QueryResultRow) {
  return {
    id: row.id,
    date: row.date.toISOString(),
    note: row.note,
    sub_property_id: row.sub_property_id,
    orilla: {
      version: row.version,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    },
  };
}
async function owned(db: PoolClient, tenant: string, id: string, lock = false) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    throw apiError(404, "not_found", "Annotation not found.");
  const row = (
    await db.query(
      `SELECT * FROM data_annotations WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL ${lock ? "FOR UPDATE" : ""}`,
      [tenant, id],
    )
  ).rows[0];
  if (!row) throw apiError(404, "not_found", "Annotation not found.");
  return row;
}
function checkVersion(row: QueryResultRow, expected: number | undefined) {
  if (expected !== undefined && row.version !== expected)
    throw apiError(
      409,
      "version_conflict",
      "The annotation changed; reload its current version.",
    );
  if (row.version >= 2147483646)
    throw apiError(
      409,
      "version_limit",
      "This annotation reached its version limit.",
    );
}
async function timeout(db: PoolClient) {
  await db.query("SET LOCAL statement_timeout='5000ms'");
}

export async function dataAnnotationRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"]) {
    const base = prefix + "/annotations";
    app.get(base, async (req) => {
      const q = annotationQuery(req.url, Date.now());
      return transaction(async (db) => {
        await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await timeout(db);
        const values: unknown[] = [req.tenantId],
          where = ["tenant_id=$1", "deleted_at IS NULL"];
        if (q.range) {
          values.push(new Date(q.range.start), new Date(q.range.end));
          where.push("date >= $2 AND date < $3");
        }
        const clause = where.join(" AND "),
          count = (
            await db.query(
              "SELECT count(*) AS n FROM data_annotations WHERE " + clause,
              values,
            )
          ).rows[0].n;
        const total = Number(count);
        if (!Number.isSafeInteger(total) || total < 0)
          throw apiError(
            409,
            "numeric_range",
            "Annotation count exceeds exact response precision.",
          );
        const rows = (
          await db.query(
            `SELECT * FROM data_annotations WHERE ${clause} ORDER BY date ${q.direction},id ${q.direction} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
            [...values, q.limit, q.offset],
          )
        ).rows;
        return {
          data: rows.map(present),
          total_row_count: total,
          ...(q.range
            ? { timeframe: [q.range.start / 1000, q.range.end / 1000] }
            : {}),
        };
      });
    });
    app.get<{ Params: { id: string } }>(base + "/:id", async (req) => {
      noQuery(req.url);
      return transaction(async (db) => {
        await timeout(db);
        return { data: present(await owned(db, req.tenantId, req.params.id)) };
      });
    });
    app.post(base, async (req, reply) => {
      noQuery(req.url);
      const input = annotationInput(req.body, "create"),
        now = Date.now();
      let replay = false;
      const result = await transaction(async (db) => {
        await timeout(db);
        await db.query("SELECT id FROM tenants WHERE id=$1 FOR UPDATE", [
          req.tenantId,
        ]);
        const hash = createHash("sha256")
          .update(
            JSON.stringify([
              input.dateMs,
              input.note,
              input.subPropertyId ?? null,
            ]),
          )
          .digest("hex");
        if (input.requestId) {
          const row = (
            await db.query(
              "SELECT * FROM data_annotations WHERE tenant_id=$1 AND creation_request_id=$2",
              [req.tenantId, input.requestId],
            )
          ).rows[0];
          if (row) {
            if (row.creation_hash !== hash)
              throw apiError(
                409,
                "request_conflict",
                "The creation request key was used with a different annotation.",
              );
            if (row.deleted_at)
              throw apiError(
                410,
                "request_deleted",
                "The annotation from this creation request was deleted.",
              );
            replay = true;
            return present(row);
          }
        }
        assertAnnotationDate(input.dateMs, now);
        const count = (
          await db.query(
            "SELECT count(*)::int AS n FROM data_annotations WHERE tenant_id=$1 AND deleted_at IS NULL",
            [req.tenantId],
          )
        ).rows[0].n;
        if (count >= 10000)
          throw apiError(
            409,
            "annotation_limit",
            "This environment already has ten thousand annotations.",
          );
        return present(
          (
            await db.query(
              `INSERT INTO data_annotations(id,tenant_id,date,note,sub_property_id,creation_request_id,creation_hash)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
              [
                randomUUID(),
                req.tenantId,
                new Date(input.dateMs),
                input.note,
                input.subPropertyId ?? null,
                input.requestId ?? null,
                hash,
              ],
            )
          ).rows[0],
        );
      });
      return reply.code(replay ? 200 : 201).send({ data: result });
    });
    app.patch<{ Params: { id: string } }>(base + "/:id", async (req) => {
      noQuery(req.url);
      const input = annotationInput(req.body, "update"),
        now = Date.now();
      return transaction(async (db) => {
        await timeout(db);
        const row = await owned(db, req.tenantId, req.params.id, true);
        checkVersion(row, input.expectedVersion);
        assertAnnotationDate(input.dateMs, now, row.date.getTime());
        const result = (
          await db.query(
            `UPDATE data_annotations SET date=$2,note=$3,sub_property_id=$4,version=version+1,updated_at=$5 WHERE id=$1 RETURNING *`,
            [
              row.id,
              new Date(input.dateMs),
              input.note,
              input.subPropertyId === undefined
                ? row.sub_property_id
                : input.subPropertyId,
              new Date(now),
            ],
          )
        ).rows[0];
        return { data: present(result) };
      });
    });
    app.delete<{ Params: { id: string } }>(
      base + "/:id",
      async (req, reply) => {
        const params = new URL(req.url, "http://local").searchParams;
        if (
          params.size &&
          (params.size !== 1 ||
            params.getAll("version").length !== 1 ||
            !/^[1-9]\d*$/.test(params.get("version") ?? ""))
        )
          throw apiError(
            400,
            "invalid_parameters",
            "Delete accepts only the current annotation version.",
          );
        const version = params.has("version")
          ? annotationVersion(Number(params.get("version")))
          : undefined;
        await transaction(async (db) => {
          await timeout(db);
          const row = await owned(db, req.tenantId, req.params.id, true);
          checkVersion(row, version);
          await db.query(
            "UPDATE data_annotations SET deleted_at=now(),updated_at=now(),version=version+1 WHERE id=$1",
            [row.id],
          );
        });
        return reply.code(204).send();
      },
    );
  }
}
