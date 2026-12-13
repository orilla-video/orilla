import { recordPrimaryIngest } from "../../../../../packages/core/usage/usage-ingest.js";
import { requestLegacyMP4 } from "../../../../../packages/core/assets/legacy-mp4.js";
import { validatePrimaryAudioInput } from "../assets/primary-audio.js";
import { requestMaster } from "../../../../../packages/core/assets/master.js";
import { recordInitialInputs } from "../../../../../packages/core/assets/inputs.js";
import {
  initialTextTracks,
  initialPrimaryAudio,
  insertTextTracks,
  publicAssetSettings,
} from "../../../../../packages/core/assets/tracks.js";
import {
  insertRenditions,
  validateStaticRequests,
} from "../../../../../packages/core/assets/renditions.js";
import {
  createHash,
  createHmac,
  randomUUID,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { Readable } from "node:stream";
import type { PoolClient } from "pg";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import {
  s3,
  deletePrefix,
} from "../../../../../packages/core/infrastructure/storage.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import {
  assetSettings,
  uploadParams,
  pagination,
  paging,
  type Page,
  type AssetSettings,
} from "../../../../../packages/contracts/mux.js";
import { hashSecret } from "./auth.js";
import { apiError } from "../../shared/auth.js";
interface DirectUpload {
  id: string;
  tenant_id: string;
  reserved_asset_id: string;
  asset_id: string | null;
  status: string;
  token_hash: string;
  cors_origin: string;
  settings: AssetSettings;
  timeout: number;
  received: string;
  total: string | null;
  expires_at: Date;
}
const tokenFor = (id: string) =>
  createHmac("sha256", config.signingSecret)
    .update("direct-upload:" + id)
    .digest("base64url");
const dto = (u: DirectUpload) => ({
  id: u.id,
  timeout: u.timeout,
  status:
    u.status === "waiting" && new Date(u.expires_at).getTime() <= Date.now()
      ? "timed_out"
      : u.status,
  cors_origin: u.cors_origin,
  new_asset_settings: publicAssetSettings(u.settings),
  ...(u.asset_id ? { asset_id: u.asset_id } : {}),
  ...(u.status === "waiting" && new Date(u.expires_at).getTime() > Date.now()
    ? { url: `${config.publicUrl}/upload/${u.id}?token=${tokenFor(u.id)}` }
    : {}),
});
const validToken = (u: DirectUpload, token: unknown) =>
  typeof token === "string" &&
  token.length < 256 &&
  timingSafeEqual(
    Buffer.from(u.token_hash, "hex"),
    Buffer.from(hashSecret(token), "hex"),
  );
const originValue = (input: string) => {
  if (input === "*") return input;
  try {
    const url = new URL(input);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      throw new Error();
    return url.origin;
  } catch {
    throw apiError(
      400,
      "invalid_parameters",
      "cors_origin must be an HTTP origin or *.",
    );
  }
};
export async function uploadCors(req: FastifyRequest) {
  const url = new URL(req.url, "http://local");
  const id = /^\/upload\/([0-9a-f-]{36})$/.exec(url.pathname)?.[1];
  if (
    !id ||
    !/^([0-9a-f]{8}-){1}[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      id,
    )
  )
    return false;
  const result = await pool.query<DirectUpload>(
    "SELECT * FROM direct_uploads WHERE id=$1",
    [id],
  );
  const u = result.rows[0];
  return u && validToken(u, url.searchParams.get("token"))
    ? u.cors_origin
    : false;
}
async function event(db: PoolClient, u: DirectUpload, type: string) {
  const data = dto(u);
  delete (data as { url?: string }).url; // Never put capability URLs in webhook payloads.
  await db.query("SELECT queue_compatible_event($1,$2,'upload',$3,$4)", [
    u.tenant_id,
    type,
    u.id,
    JSON.stringify(data),
  ]);
}
async function finish(db: PoolClient, u: DirectUpload) {
  const total = Number(u.total);
  const chunks = await db.query(
    "SELECT * FROM upload_chunks WHERE upload_id=$1 ORDER BY start_byte",
    [u.id],
  );
  async function* source() {
    for (const chunk of chunks.rows) {
      const result = await s3.send(
        new GetObjectCommand({ Bucket: config.bucket, Key: chunk.object_key }),
      );
      const body = result.Body as NodeJS.ReadableStream & { destroy(): void };
      try {
        for await (const bytes of body) yield bytes;
      } finally {
        body.destroy();
      }
    }
  }
  const key = `assets/${u.reserved_asset_id}/source`;
  // Each acknowledged chunk is durable. Concatenation streams to S3 with a known length;
  // it never assembles a multi-GB source in memory and safely repeats after rollback/restart.
  const stream = Readable.from(source());
  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: stream,
        ContentLength: total,
        ContentType: "application/octet-stream",
      }),
    );
  } finally {
    stream.destroy();
  }
  if (new Date(u.expires_at).getTime() <= Date.now())
    throw apiError(410, "upload_closed", "Upload expired before completion.");
  await db.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,mux_managed,compat_settings,source_ingested_at) VALUES($1,$2,$3,$4,'direct-upload.mp4','processing',$5,$6,true,$7,clock_timestamp())",
    [
      u.reserved_asset_id,
      u.tenant_id,
      randomUUID(),
      u.settings.meta?.title ?? "Direct upload",
      key,
      total,
      JSON.stringify(publicAssetSettings(u.settings)),
    ],
  );
  await recordPrimaryIngest(db, u.reserved_asset_id, 1, "upload");
  const policies = u.settings.playback_policies ?? [];
  for (const policy of typeof policies === "string" ? [policies] : policies)
    await db.query(
      "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,$3)",
      [randomBytes(24).toString("base64url"), u.reserved_asset_id, policy],
    );
  await db.query(
    "UPDATE direct_uploads SET status='asset_created',asset_id=reserved_asset_id WHERE id=$1",
    [u.id],
  );
  u.status = "asset_created";
  u.asset_id = u.reserved_asset_id;
  const tracks = initialTextTracks(u.settings.inputs),
    trackIds = await insertTextTracks(db, u.asset_id!, tracks);
  await recordInitialInputs(
    db,
    u.asset_id!,
    initialPrimaryAudio(u.settings.inputs),
    tracks,
    trackIds,
    u.settings.inputs,
  );
  u.settings = publicAssetSettings(u.settings);
  await db.query("UPDATE direct_uploads SET settings=$2 WHERE id=$1", [
    u.id,
    JSON.stringify(u.settings),
  ]);
  await insertRenditions(db, u.asset_id!, u.settings.static_renditions ?? []);
  if (u.settings.mp4_support !== undefined)
    await requestLegacyMP4(db, u.asset_id!, u.settings.mp4_support);
  if (u.settings.master_access === "temporary")
    await requestMaster(db, u.asset_id!, "temporary");
  await event(db, u, "video.upload.asset_created");
  await db.query(
    "SELECT queue_compatible_event($1,'video.asset.created','asset',$2::text,compatible_asset_data($2::text::uuid))",
    [u.tenant_id, u.asset_id],
  );
  await db.query(
    "INSERT INTO job_outbox(kind,asset_id,generation) VALUES('encode',$1,1) ON CONFLICT DO NOTHING",
    [u.asset_id],
  );
}
export async function compatibleUploadRoutes(app: FastifyInstance) {
  app.post<{
    Body: {
      cors_origin: string;
      timeout?: number;
      new_asset_settings?: AssetSettings;
    };
  }>(
    "/video/v1/uploads",
    {
      preValidation: async (req) => {
        validatePrimaryAudioInput(req.body?.new_asset_settings?.inputs?.[0]);
      },
      schema: {
        tags: ["Compatible Uploads"],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["cors_origin"],
          properties: {
            cors_origin: { type: "string", maxLength: 2048 },
            timeout: {
              type: "integer",
              minimum: 60,
              maximum: 604800,
              default: 3600,
            },
            new_asset_settings: assetSettings,
          },
        },
      },
    },
    async (req, reply) => {
      try {
        initialTextTracks(req.body.new_asset_settings?.inputs);
      } catch {
        throw apiError(
          400,
          "invalid_parameters",
          "Invalid initial text tracks.",
        );
      }
      const invalid = validateStaticRequests(
        req.body.new_asset_settings?.static_renditions ?? [],
        req.body.new_asset_settings?.mp4_support,
      );
      if (invalid) throw apiError(400, "invalid_parameters", invalid);
      const id = randomUUID(),
        timeout = req.body.timeout ?? 3600,
        origin = originValue(req.body.cors_origin);
      const u = await transaction(async (db) => {
        const row = await db.query<DirectUpload>(
          `INSERT INTO direct_uploads(id,tenant_id,reserved_asset_id,token_hash,cors_origin,settings,timeout,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,now()+$7::integer*interval '1 second') RETURNING *`,
          [
            id,
            req.tenantId,
            randomUUID(),
            hashSecret(tokenFor(id)),
            origin,
            JSON.stringify(req.body.new_asset_settings ?? {}),
            timeout,
          ],
        );
        await event(db, row.rows[0], "video.upload.created");
        return row.rows[0];
      });
      return reply
        .code(201)
        .header("Cache-Control", "no-store")
        .send({ data: dto(u) });
    },
  );
  app.get<{ Querystring: Page }>(
    "/video/v1/uploads",
    { schema: { tags: ["Compatible Uploads"], querystring: pagination } },
    async (req) => {
      const { limit, offset } = paging(req.query);
      const result = await pool.query<DirectUpload>(
        "SELECT * FROM direct_uploads WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",
        [req.tenantId, limit, offset],
      );
      return { data: result.rows.map(dto) };
    },
  );
  app.get<{ Params: { id: string } }>(
    "/video/v1/uploads/:id",
    { schema: { tags: ["Compatible Uploads"], params: uploadParams } },
    async (req) => {
      const result = await pool.query<DirectUpload>(
        "SELECT * FROM direct_uploads WHERE id=$1 AND tenant_id=$2",
        [req.params.id, req.tenantId],
      );
      if (!result.rowCount)
        throw apiError(404, "not_found", "Upload not found.");
      return { data: dto(result.rows[0]) };
    },
  );
  app.put<{ Params: { id: string } }>(
    "/video/v1/uploads/:id/cancel",
    { schema: { tags: ["Compatible Uploads"], params: uploadParams } },
    async (req) => ({
      data: await transaction(async (db) => {
        const result = await db.query<DirectUpload>(
          "SELECT * FROM direct_uploads WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
          [req.params.id, req.tenantId],
        );
        const u = result.rows[0];
        if (!u) throw apiError(404, "not_found", "Upload not found.");
        if (
          u.status !== "waiting" ||
          new Date(u.expires_at).getTime() <= Date.now()
        )
          throw apiError(403, "forbidden", "Upload is no longer waiting.");
        await db.query(
          "UPDATE direct_uploads SET status='cancelled' WHERE id=$1",
          [u.id],
        );
        u.status = "cancelled";
        await event(db, u, "video.upload.cancelled");
        return dto(u);
      }),
    }),
  );
  await app.register(async (ingress) => {
    ingress.removeAllContentTypeParsers();
    ingress.addContentTypeParser(
      "*",
      { parseAs: "buffer" },
      (_req, body, done) => done(null, body),
    );
    ingress.put<{
      Params: { id: string };
      Querystring: { token?: string };
      Body: Buffer;
    }>(
      "/upload/:id",
      {
        bodyLimit: 64 * 1024 ** 2,
        schema: { hide: true, params: uploadParams },
        onRequest: async (req) => {
          if (
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
              req.params.id,
            )
          )
            throw apiError(404, "not_found", "Upload not found.");
          const r = await pool.query<DirectUpload>(
            "SELECT * FROM direct_uploads WHERE id=$1",
            [req.params.id],
          );
          const u = r.rows[0];
          if (!u || !validToken(u, req.query.token))
            throw apiError(401, "unauthorized", "Invalid upload URL.");
          if (
            req.headers.origin &&
            u.cors_origin !== "*" &&
            req.headers.origin !== u.cors_origin
          )
            throw apiError(403, "forbidden", "Upload origin is not allowed.");
        },
      },
      async (req, reply) => {
        const result = await transaction(async (db) => {
          const locked = await db.query<DirectUpload>(
            "SELECT * FROM direct_uploads WHERE id=$1 FOR UPDATE",
            [req.params.id],
          );
          const u = locked.rows[0];
          if (
            new Date(u.expires_at).getTime() <= Date.now() ||
            !["waiting", "asset_created"].includes(u.status)
          )
            throw apiError(410, "upload_closed", "Upload is closed.");
          const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
          const header = req.headers["content-range"];
          const probe =
            typeof header === "string"
              ? /^bytes \*\/(\d+|\*)$/.exec(header)
              : null;
          const range =
            typeof header === "string"
              ? /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(header)
              : null;
          if (!probe && !range && header !== undefined)
            throw apiError(400, "invalid_parameters", "Invalid Content-Range.");
          let total: number | null = probe
            ? probe[1] === "*"
              ? null
              : Number(probe[1])
            : range
              ? range[3] === "*"
                ? null
                : Number(range[3])
              : body.length;
          if (
            total !== null &&
            (!Number.isSafeInteger(total) ||
              total <= 0 ||
              total > config.maxBytes)
          )
            throw apiError(
              413,
              "invalid_parameters",
              "Invalid source size (maximum 5 GiB).",
            );
          if (u.total !== null && total !== null && Number(u.total) !== total)
            throw apiError(409, "conflict", "Upload total changed.");
          total = total ?? (u.total === null ? null : Number(u.total));
          if (probe) {
            if (body.length)
              throw apiError(
                400,
                "invalid_parameters",
                "Status probes must be empty.",
              );
            if (total !== null && total < Number(u.received))
              throw apiError(
                409,
                "conflict",
                "Total is smaller than received data.",
              );
          } else {
            const start = range ? Number(range[1]) : 0,
              end = range ? Number(range[2]) : body.length - 1;
            if (
              !Number.isSafeInteger(start) ||
              !Number.isSafeInteger(end) ||
              start < 0 ||
              end < start ||
              end - start + 1 !== body.length ||
              end >= config.maxBytes ||
              (total !== null && end >= total)
            )
              throw apiError(
                400,
                "invalid_parameters",
                "Range and body size do not match.",
              );
            if (
              (total === null || end + 1 < total) &&
              body.length % (256 * 1024) !== 0
            )
              throw apiError(
                400,
                "invalid_parameters",
                "Non-final chunks must be multiples of 256 KiB.",
              );
            const digest = createHash("sha256").update(body).digest("hex");
            if (start < Number(u.received)) {
              const old = await db.query(
                "SELECT size_bytes,digest FROM upload_chunks WHERE upload_id=$1 AND start_byte=$2",
                [u.id, start],
              );
              if (
                old.rows[0]?.digest !== digest ||
                old.rows[0]?.size_bytes !== body.length
              )
                throw apiError(
                  409,
                  "conflict",
                  "Retransmission does not match stored bytes.",
                );
            } else {
              if (start !== Number(u.received) || u.status !== "waiting")
                throw apiError(
                  409,
                  "conflict",
                  "Chunk must start at the acknowledged offset.",
                );
              // Reserve growth or shrink a now-known total before accepting object
              // bytes. Unchanged ranges retain their existing admission credit.
              await db.query(
                `UPDATE direct_uploads SET total=$2,source_reserved_bytes=GREATEST(source_reserved_bytes,$3::bigint) WHERE id=$1`,
                [u.id, total, end + 1],
              );
              const key = `assets/${u.reserved_asset_id}/ingress/${start}`;
              await s3.send(
                new PutObjectCommand({
                  Bucket: config.bucket,
                  Key: key,
                  Body: body,
                  ContentLength: body.length,
                }),
              );
              await db.query(
                "INSERT INTO upload_chunks(upload_id,start_byte,size_bytes,digest,object_key) VALUES($1,$2,$3,$4,$5)",
                [u.id, start, body.length, digest, key],
              );
              u.received = String(end + 1);
            }
          }
          u.total = total === null ? null : String(total);
          await db.query(
            "UPDATE direct_uploads SET received=$2,total=$3 WHERE id=$1",
            [u.id, u.received, u.total],
          );
          if (
            u.status === "waiting" &&
            total !== null &&
            Number(u.received) === total
          )
            await finish(db, u);
          return {
            complete: u.status === "asset_created",
            received: Number(u.received),
          };
        });
        if (result.received)
          reply.header("Range", `bytes=0-${result.received - 1}`);
        return (
          reply
            .header("Cache-Control", "no-store")
            // Browsers hide308 when fetch uses manual redirects. Our SDK opts into
            // a non-redirect acknowledgement; existing Mux/UpChunk clients keep308.
            .code(
              result.complete
                ? 200
                : req.headers["x-orilla-upload-protocol"] === "range-v1"
                  ? 202
                  : 308,
            )
            .send()
        );
      },
    );
  });
}
export async function reconcileDirectUploads() {
  await pool.query(
    "UPDATE direct_uploads SET status='timed_out' WHERE status='waiting' AND expires_at<=now()",
  );
  // Lock against ingress/finalization; a crash leaves cleanup eligible for retry.
  await transaction(async (db) => {
    const rows = await db.query<DirectUpload>(
      "SELECT * FROM direct_uploads WHERE status<>'waiting' AND cleaned_at IS NULL ORDER BY created_at LIMIT 10 FOR UPDATE SKIP LOCKED",
    );
    for (const u of rows.rows) {
      await deletePrefix(
        `assets/${u.reserved_asset_id}/${u.status === "asset_created" ? "ingress/" : ""}`,
      );
      await db.query("UPDATE direct_uploads SET cleaned_at=now() WHERE id=$1", [
        u.id,
      ]);
    }
  });
}
