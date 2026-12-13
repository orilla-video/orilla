import { expect, it } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import pg from "pg";
import { config } from "../packages/core/infrastructure/config.js";
const execute = promisify(execFile);
function loopbackUpgradeUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Error("Loopback fixtures only.");
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    url.search ||
    url.hash
  )
    throw Error("Loopback fixtures only.");
  return url;
}

it.each([
  "postgres://fixture:fixture@127.0.0.1/db?host=remote.example",
  "postgres://fixture:fixture@127.0.0.1/db?%68ost=remote.example",
  "postgres://fixture:fixture@127.0.0.1/db?port=9999",
  "postgres://fixture:fixture@127.0.0.1/db#fragment",
  "socket://127.0.0.1/tmp/fixture",
  "postgres://fixture:fixture@remote.example/db",
  "invalid fixture URL",
])("rejects an unsafe upgrade fixture URL (%#)", (value) => {
  expect(() => loopbackUpgradeUrl(value)).toThrow("Loopback fixtures only.");
});

it("preserves a plain loopback PostgreSQL URL", () => {
  const value = "postgresql://fixture:fixture@127.0.0.1:5548/db";
  expect(loopbackUpgradeUrl(value).href).toBe(value);
});

const families = [
  "legacy_mp4_attempts",
  "track_attempts",
  "audio_presentation_attempts",
  "static_attempts",
  "master_attempts",
  "image_attempts",
];
const outboxes = [
  "job_outbox",
  "rendition_outbox",
  "track_outbox",
  "master_outbox",
  "legacy_mp4_outbox",
];
const preserved = [
  "tenants",
  "organizations",
  "environments",
  "dashboard_users",
  "memberships",
  "api_keys",
  "access_tokens",
  "dashboard_sessions",
  "dashboard_mfa",
  "dashboard_mfa_recovery_codes",
  "deployment_bootstrap_state",
  "assets",
  "uploads",
  "direct_uploads",
  "upload_chunks",
  "asset_events",
  "static_renditions",
  "text_tracks",
  "audio_presentations",
  "master_exports",
  "legacy_mp4_exports",
  "image_cache",
  "data_view_exports",
  "data_view_export_files",
  ...families,
  ...outboxes,
];
it.skipIf(process.env.ORILLA_RELEASE_UPGRADE !== "1")(
  "candidate migration upgrades the recorded release schema without replacing identities or cleanup intent, and preserves configured state on rerun",
  async () => {
    const image = process.env.ORILLA_RELEASE_IMAGE;
    if (!image)
      throw Error("Set ORILLA_RELEASE_IMAGE to the built candidate image.");
    const baseline = process.env.ORILLA_UPGRADE_BASE_COMMIT ?? "93205ed";
    if (!/^[a-f0-9]{7,40}$/.test(baseline))
      throw Error("Use an immutable baseline source commit.");
    const databaseUrl = loopbackUpgradeUrl(config.databaseUrl);
    const schema = (
      await execute("git", ["show", `${baseline}:packages/core/schema.sql`], {
        maxBuffer: 2 * 1024 ** 2,
      })
    ).stdout;
    const admin = new pg.Pool({ connectionString: databaseUrl.href });
    const name = "releaseupgrade_" + randomUUID().replaceAll("-", "");
    const url = new URL(databaseUrl.href);
    url.pathname = "/" + name;
    const db = new pg.Pool({ connectionString: url.href });
    const actions: string[] = [];
    const storage = createServer((req, res) => {
      const path = new URL(req.url!, "http://fixture");
      const bucket = path.pathname.replace(/\/$/, "") === "/video";
      if (
        bucket &&
        (req.method === "HEAD" ||
          (req.method === "PUT" && path.searchParams.has("cors")))
      ) {
        actions.push(req.method === "HEAD" ? "bucket_head" : "bucket_cors");
        req.resume();
        res.writeHead(200);
        res.end();
      } else {
        res.writeHead(403);
        res.end();
      }
    });
    let created = false,
      sequence = 0;
    const containers: string[] = [];
    try {
      await admin.query(`CREATE DATABASE "${name}"`);
      created = true;
      await db.query(schema);
      const tenant = randomUUID(),
        user = randomUUID(),
        ready = randomUUID(),
        processing = randomUUID(),
        deleted = randomUUID();
      await db.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Preserved workspace')",
        [tenant],
      );
      await db.query(
        "INSERT INTO organizations(id,name) VALUES($1,'Preserved organization')",
        [tenant],
      );
      await db.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$1,'Preserved environment')",
        [tenant],
      );
      await db.query(
        "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,'retained@example.test','Retained user','retained-password-hash')",
        [user],
      );
      await db.query(
        "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
        [tenant, user],
      );
      await db.query(
        "INSERT INTO api_keys(key_hash,tenant_id) VALUES('retained-key-hash',$1)",
        [tenant],
      );
      await db.query(
        "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES('retained-access-token','retained-secret-hash',$1,ARRAY['video:read'])",
        [tenant],
      );
      await db.query(
        "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES('retained-session-hash',$1,'retained-csrf-hash',now()+interval '1 hour')",
        [user],
      );
      await db.query(
        "INSERT INTO dashboard_mfa(user_id,secret_ciphertext,generation) VALUES($1,'retained-encrypted-material',$2)",
        [user, randomUUID()],
      );
      await db.query(
        "INSERT INTO dashboard_mfa_recovery_codes(user_id,code_hash) VALUES($1,'retained-recovery-hash')",
        [user],
      );
      await db.query(
        `CREATE TABLE deployment_bootstrap_state(initialized boolean PRIMARY KEY DEFAULT true CHECK(initialized), version integer NOT NULL CHECK(version=1),environment_id uuid NOT NULL,admin_user_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now())`,
      );
      await db.query(
        "INSERT INTO deployment_bootstrap_state(version,environment_id,admin_user_id) VALUES(1,$1,$2)",
        [tenant, randomUUID()],
      );
      for (const [id, status, size] of [
        [ready, "ready", 1024],
        [processing, "processing", 0],
        [deleted, "deleted", 999],
      ] as const)
        await db.query(
          "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,mux_managed) VALUES($1,$2,$3,'Retained title','source.mp4',$4,$5,$6,$7,true)",
          [
            id,
            tenant,
            randomUUID(),
            status,
            `source/${id}`,
            size,
            `assets/${id}/published`,
          ],
        );
      const nativeUpload = randomUUID(),
        dataExport = randomUUID(),
        exportFile = randomUUID();
      await db.query(
        "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,s3_id,object_key,status,size_bytes) VALUES($1,$2,$3,'retained-native-request','retained-native-hash','retained-multipart-id','retained/native-source','cancelled',16)",
        [nativeUpload, tenant, deleted],
      );
      await db.query(
        "INSERT INTO data_view_exports(id,tenant_id,export_date,published_file_id) VALUES($1,$2,'2026-10-01',$3)",
        [dataExport, tenant, exportFile],
      );
      await db.query(
        "INSERT INTO data_view_export_files(id,tenant_id,export_id,export_date,generation,schema_id,status,object_key) VALUES($1,$2,$3,'2026-10-01',1,'retained-schema','obsolete','retained/export.csv.gz')",
        [exportFile, tenant, dataExport],
      );
      const uploads: string[] = [];
      for (const [status, total, expires] of [
        ["waiting", 4096, "1 hour"],
        ["waiting", null, "1 hour"],
        ["waiting", 2048, "-1 day"],
        ["cancelled", 16, "-100 days"],
      ] as const) {
        const id = randomUUID();
        uploads.push(id);
        await db.query(
          "INSERT INTO direct_uploads(id,tenant_id,reserved_asset_id,status,token_hash,cors_origin,settings,timeout,total,expires_at) VALUES($1,$2,$3,$4,'retained-upload-hash','https://example.test','{}',3600,$5,now()+$6::interval)",
          [id, tenant, randomUUID(), status, total, expires],
        );
      }
      await db.query(
        "INSERT INTO upload_chunks(upload_id,start_byte,size_bytes,digest,object_key) VALUES($1,0,16,'retained-digest','retained-chunk-key')",
        [uploads[3]],
      );
      await db.query(
        "INSERT INTO asset_events(asset_id,generation,type,created_at) VALUES($1,1,'ready',now()-interval '100 days')",
        [ready],
      );
      const rendition = randomUUID(),
        track = randomUUID(),
        master = randomUUID(),
        imageId = randomUUID();
      await db.query(
        "INSERT INTO static_renditions(id,asset_id,resolution,name,status,output_prefix) VALUES($1,$2,'highest','video.mp4','ready','retained/static')",
        [rendition, ready],
      );
      await db.query(
        "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,status,output_prefix) VALUES($1,$2,'subtitles','en','Retained text','ready','retained/track')",
        [track, ready],
      );
      await db.query(
        "INSERT INTO master_exports(id,asset_id,asset_generation,status,output_prefix) VALUES($1,$2,1,'ready','retained/master')",
        [master, ready],
      );
      await db.query(
        "INSERT INTO legacy_mp4_exports(asset_id,mode,status,asset_generation,output_prefix) VALUES($1,'standard','ready',1,'retained/legacy')",
        [ready],
      );
      await db.query(
        "INSERT INTO image_cache(id,asset_id,generation,cache_key,options,status,output_prefix) VALUES($1,$2,1,'fixture','{}','ready','retained/image')",
        [imageId, ready],
      );
      await db.query(
        "INSERT INTO audio_presentations(asset_id,asset_generation,status,output_prefix) VALUES($1,1,'ready','retained/presentation')",
        [ready],
      );
      const parentKeys = [
        "asset_id",
        "track_id",
        "asset_id",
        "rendition_id",
        "export_id",
        "image_id",
      ];
      const parentIds = [ready, track, ready, rendition, master, imageId];
      for (const [i, table] of families.entries())
        await db.query(
          `INSERT INTO ${table}(token,${parentKeys[i]},output_prefix${i === 0 ? ",generation" : ""}) VALUES($1,$2,$3${i === 0 ? ",1" : ""})`,
          [randomUUID(), parentIds[i], `obsolete/${table}`],
        );
      await db.query(
        "INSERT INTO job_outbox(kind,asset_id,generation,sent_at) VALUES('encode',$1,1,now())",
        [processing],
      );
      await db.query(
        "INSERT INTO rendition_outbox(rendition_id,kind,generation,sent_at) VALUES($1,'static-cleanup',1,now())",
        [rendition],
      );
      await db.query(
        "INSERT INTO track_outbox(track_id,kind,generation,sent_at) VALUES($1,'track-cleanup',1,now())",
        [track],
      );
      await db.query(
        "INSERT INTO master_outbox(export_id,kind,generation,sent_at) VALUES($1,'master-cleanup',1,now())",
        [master],
      );
      await db.query(
        "INSERT INTO legacy_mp4_outbox(asset_id,kind,generation,sent_at) VALUES($1,'legacy-mp4-cleanup',1,now())",
        [ready],
      );
      // Compare original columns only; added fields have separate migration assertions.
      const columns = new Map<string, string[]>();
      for (const table of preserved)
        columns.set(
          table,
          (
            await db.query(
              "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",
              [table],
            )
          ).rows.map((row) => row.column_name),
        );
      const snapshot = async () => {
        const data: unknown[] = [];
        for (const table of preserved) {
          const names = columns
            .get(table)!
            .map((col) => '"' + col + '"')
            .join(",");
          data.push(
            (
              await db.query(
                `SELECT to_jsonb(t) value FROM (SELECT ${names} FROM ${table}) t ORDER BY to_jsonb(t)::text`,
              )
            ).rows,
          );
        }
        return createHash("sha256").update(JSON.stringify(data)).digest("hex");
      };
      const before = await snapshot();
      await new Promise<void>((resolve) =>
        storage.listen(0, "127.0.0.1", resolve),
      );
      const endpoint = `http://127.0.0.1:${(storage.address() as { port: number }).port}`;
      const env = {
        ...process.env,
        DATABASE_URL: url.href,
        S3_ENDPOINT: endpoint,
        S3_PUBLIC_ENDPOINT: endpoint,
        S3_ACCESS_KEY: "fixture_access_0123456789",
        S3_SECRET_KEY: "fixture_secret_01234567890123456789",
        SIGNING_SECRET: randomBytes(32).toString("hex"),
        MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
        BOOTSTRAP_EMAIL: "new-bootstrap@example.test",
        BOOTSTRAP_PASSWORD: "new-fixture-password-0123456789",
        BOOTSTRAP_ENVIRONMENT_ID: tenant,
        BOOTSTRAP_TOKEN_ID: "new_fixture_access_token",
        BOOTSTRAP_TOKEN_SECRET: "new-fixture-token-secret-0123456789",
        BOOTSTRAP_API_KEY: "new-fixture-api-key-0123456789",
      };
      const run = async (script: string) => {
        const names = [
          "DATABASE_URL",
          "S3_ENDPOINT",
          "S3_PUBLIC_ENDPOINT",
          "S3_ACCESS_KEY",
          "S3_SECRET_KEY",
          "SIGNING_SECRET",
          "MFA_ENCRYPTION_KEY",
          "BOOTSTRAP_EMAIL",
          "BOOTSTRAP_PASSWORD",
          "BOOTSTRAP_ENVIRONMENT_ID",
          "BOOTSTRAP_TOKEN_ID",
          "BOOTSTRAP_TOKEN_SECRET",
          "BOOTSTRAP_API_KEY",
        ];
        const container = name + "-init-" + ++sequence;
        containers.push(container);
        return execute(
          "podman",
          [
            "run",
            "--rm",
            "--name",
            container,
            "--network",
            "host",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--memory=512m",
            "--cpus=1",
            "--pids-limit=128",
            "--tmpfs=/tmp:rw,noexec,nosuid,size=64m,mode=1777",
            ...names.flatMap((name) => ["--env", name]),
            image,
            "node",
            `scripts/${script}.js`,
          ],
          { env, maxBuffer: 2 * 1024 ** 2, timeout: 45000 },
        );
      };
      await run("migrate");
      await run("bootstrap-production");
      expect(await snapshot()).toBe(before);
      expect(
        (
          await db.query(
            "SELECT next_cleanup_at::text,cleanup_s3_id FROM uploads WHERE id=$1",
            [nativeUpload],
          )
        ).rows[0],
      ).toEqual({ next_cleanup_at: "-infinity", cleanup_s3_id: null });
      expect(
        (
          await db.query(
            "SELECT writer_finished_at,cleaned_at FROM data_view_export_files WHERE id=$1",
            [exportFile],
          )
        ).rows[0],
      ).toEqual({ writer_finished_at: null, cleaned_at: null });
      const quotas = (
        await db.query(
          "SELECT max_assets,max_active_ingests,max_source_bytes FROM environment_quotas WHERE tenant_id=$1",
          [tenant],
        )
      ).rows[0];
      expect(quotas).toEqual({
        max_assets: null,
        max_active_ingests: null,
        max_source_bytes: null,
      });
      expect(
        (
          await db.query("SELECT source_reserved_bytes FROM assets ORDER BY id")
        ).rows
          .map((row) => row.source_reserved_bytes)
          .sort(),
      ).toEqual(["0", "1024", "5368709120"]);
      for (const [i, id] of uploads.entries())
        expect(
          (
            await db.query(
              "SELECT source_reserved_bytes,digests_pruned_at FROM direct_uploads WHERE id=$1",
              [id],
            )
          ).rows[0],
        ).toEqual({
          source_reserved_bytes: ["4096", "5368709120", "0", "0"][i],
          digests_pruned_at: null,
        });
      for (const table of families) {
        expect(
          (await db.query(`SELECT writer_finished_at,cleaned_at FROM ${table}`))
            .rows[0],
        ).toEqual({ writer_finished_at: null, cleaned_at: null });
        if (table !== "legacy_mp4_attempts")
          expect(
            (
              await db.query(
                `SELECT ${table === "audio_presentation_attempts" ? "asset_generation" : "generation"} AS generation FROM ${table}`,
              )
            ).rows[0].generation,
          ).toBeNull();
      }
      for (const table of outboxes)
        expect(
          (
            await db.query(
              `SELECT queue_job_id,cleanup_checked_at FROM ${table}`,
            )
          ).rows[0],
        ).toEqual({ queue_job_id: null, cleanup_checked_at: null });
      expect(
        (await db.query("SELECT completed_at FROM legacy_mp4_outbox")).rows[0]
          .completed_at,
      ).toBeNull();
      const indexes = families.flatMap((table) => [
        table + "_retention",
        table + "_pending_cleanup",
      ]);
      indexes.push(
        "uploads_primary_pending_cleanup",
        "data_view_exports_published_file",
        "data_view_exports_processing_file",
        "data_view_export_files_retention",
        "data_view_export_files_pending_cleanup",
      );
      expect(
        (
          await db.query(
            "SELECT count(*)::int n FROM pg_indexes WHERE schemaname='public' AND indexname=ANY($1::text[])",
            [indexes],
          )
        ).rows[0].n,
      ).toBe(17);
      await db.query(
        "UPDATE environment_quotas SET max_assets=100,max_active_ingests=10,max_source_bytes=107374182400 WHERE tenant_id=$1",
        [tenant],
      );
      await db.query(
        "UPDATE static_attempts SET generation=3,writer_finished_at='2026-10-15T00:00:00Z',cleaned_at='2026-10-16T00:00:00Z'",
      );
      await db.query(
        "UPDATE rendition_outbox SET queue_job_id=$1,cleanup_checked_at=now()",
        [randomUUID()],
      );
      const confirmed = (
        await db.query(
          "SELECT generation,writer_finished_at,cleaned_at FROM static_attempts",
        )
      ).rows;
      const queue = (
        await db.query(
          "SELECT queue_job_id,cleanup_checked_at FROM rendition_outbox",
        )
      ).rows;
      await db.query(
        "UPDATE uploads SET cleanup_s3_id='retained-cleanup-id',next_cleanup_at='2026-10-18T00:00:00Z' WHERE id=$1",
        [nativeUpload],
      );
      await db.query(
        "UPDATE data_view_export_files SET writer_finished_at='2026-10-15T00:00:00Z',cleaned_at='2026-10-16T00:00:00Z' WHERE id=$1",
        [exportFile],
      );
      const nativeCleanup = (
        await db.query(
          "SELECT next_cleanup_at,cleanup_s3_id FROM uploads WHERE id=$1",
          [nativeUpload],
        )
      ).rows;
      const exportCleanup = (
        await db.query(
          "SELECT writer_finished_at,cleaned_at FROM data_view_export_files WHERE id=$1",
          [exportFile],
        )
      ).rows;
      await run("migrate");
      await run("bootstrap-production");
      expect(await snapshot()).toBe(before);
      expect(
        (
          await db.query(
            "SELECT max_assets,max_active_ingests,max_source_bytes FROM environment_quotas WHERE tenant_id=$1",
            [tenant],
          )
        ).rows[0],
      ).toEqual({
        max_assets: 100,
        max_active_ingests: 10,
        max_source_bytes: "107374182400",
      });
      expect(
        (
          await db.query(
            "SELECT generation,writer_finished_at,cleaned_at FROM static_attempts",
          )
        ).rows,
      ).toEqual(confirmed);
      expect(
        (
          await db.query(
            "SELECT queue_job_id,cleanup_checked_at FROM rendition_outbox",
          )
        ).rows,
      ).toEqual(queue);
      expect(
        (
          await db.query(
            "SELECT next_cleanup_at,cleanup_s3_id FROM uploads WHERE id=$1",
            [nativeUpload],
          )
        ).rows,
      ).toEqual(nativeCleanup);
      expect(
        (
          await db.query(
            "SELECT writer_finished_at,cleaned_at FROM data_view_export_files WHERE id=$1",
            [exportFile],
          )
        ).rows,
      ).toEqual(exportCleanup);
      expect(actions).toEqual([
        "bucket_head",
        "bucket_cors",
        "bucket_head",
        "bucket_cors",
      ]);
      containers.push(name + "-probe");
      const probe = await execute(
        "podman",
        [
          "run",
          "--rm",
          "--name",
          name + "-probe",
          "--read-only",
          "--network",
          "none",
          "--tmpfs=/tmp:rw,noexec,nosuid,size=64m,mode=1777",
          image,
          "node",
          "--input-type=module",
          "--eval",
          `import {readFile,access}from'node:fs/promises';import{createHash}from'node:crypto';await import('./apps/api/src/app.js');for(const p of ['scripts/inspect-operations.js','scripts/serve-operations-metrics.js','packages/core/infrastructure/worker-temporary-storage.js','packages/core/infrastructure/readiness.js','packages/core/infrastructure/api-readiness-metrics.js','apps/api/src/modules/uploads/native-upload-cleanup.js'])await access(p);console.log(createHash('sha256').update(await readFile('packages/core/schema.sql')).digest('hex'));`,
        ],
        { timeout: 15000, maxBuffer: 2 * 1024 ** 2 },
      );
      expect(probe.stdout.trim()).toBe(
        createHash("sha256")
          .update(await readFile("packages/core/schema.sql"))
          .digest("hex"),
      );
    } finally {
      for (const container of containers)
        await execute("podman", ["rm", "-f", container]).catch(() => {});
      if (storage.listening)
        await new Promise<void>((resolve) => storage.close(() => resolve()));
      await db.end();
      if (created) await admin.query(`DROP DATABASE "${name}"`);
      await admin.end();
    }
  },
  120000,
);
