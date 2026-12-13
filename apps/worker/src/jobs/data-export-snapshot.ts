import { createHash } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import type { PoolClient } from "pg";
import { pool } from "../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../packages/core/infrastructure/config.js";
import {
  dataViewCsv,
  utcExportWindow,
  type ExportViewRow,
} from "../../../../packages/data/src/view-export-csv.js";

export class DataViewExportLimitError extends Error {
  readonly code = "EXPORT_TOO_LARGE";
  constructor() {
    super("Daily view export exceeds configured resource limits.");
  }
}

/** The caller owns a repeatable-read transaction, shared with all cursor batches. */
export async function* readDataViewExportRows(
  db: PoolClient,
  tenantId: string,
  date: string,
  signal?: AbortSignal,
): AsyncGenerator<ExportViewRow> {
  const { start, end } = utcExportWindow(date);
  signal?.throwIfAborted();
  await db.query(
    `DECLARE data_view_export_cursor NO SCROLL CURSOR FOR
    SELECT v.id,v.tenant_id,
      v.projection || jsonb_build_object(
        'errors',COALESCE((SELECT jsonb_build_array(e.value)
          FROM jsonb_array_elements(COALESCE(v.projection->'errors','[]'::jsonb)) WITH ORDINALITY e(value,ordinality)
          ORDER BY CASE WHEN e.value->'operational'='true'::jsonb THEN 0 ELSE 1 END,e.ordinality LIMIT 1),'[]'::jsonb),
        'integrity',jsonb_build_object('counterRegressions','[]'::jsonb)
      ) AS projection FROM data_views v
    WHERE v.tenant_id=$1 AND v.finalized_at IS NOT NULL AND v.projection->>'attempted'='true'
      AND COALESCE((v.projection->>'endedAt')::bigint,(v.projection->>'lastOccurredAt')::bigint)>=$2
      AND COALESCE((v.projection->>'endedAt')::bigint,(v.projection->>'lastOccurredAt')::bigint)<$3
    ORDER BY v.id`,
    [tenantId, start.getTime(), end.getTime()],
  );
  try {
    for (;;) {
      signal?.throwIfAborted();
      const batch = await db.query(
        "FETCH FORWARD 500 FROM data_view_export_cursor",
      );
      if (!batch.rows.length) return;
      for (const row of batch.rows) {
        signal?.throwIfAborted();
        yield {
          id: row.id,
          tenantId: row.tenant_id,
          projection: row.projection,
        };
      }
    }
  } finally {
    try {
      await db.query("CLOSE data_view_export_cursor");
    } catch {
      /* A failed transaction releases the cursor on rollback. */
    }
  }
}

export interface DataViewExportSnapshot {
  rowCount: number;
  uncompressedBytes: number;
  compressedBytes: number;
  sha256: string;
  snapshotAt: Date;
}

/** Writes a private complete local artifact; publication/upload belong to the fenced job. */
export async function writeDataViewExportSnapshot({
  tenantId,
  date,
  destination,
  signal,
}: {
  tenantId: string;
  date: string;
  destination: string;
  signal?: AbortSignal;
}): Promise<DataViewExportSnapshot> {
  utcExportWindow(date);
  signal?.throwIfAborted();
  const limits = {
    rows: config.dataExportMaxRows,
    uncompressed: config.dataExportMaxUncompressedBytes,
    compressed: config.dataExportMaxCompressedBytes,
  };
  for (const [value, max] of [
    [limits.rows, 100000],
    [limits.uncompressed, 134217728],
    [limits.compressed, 67108864],
  ]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > max)
      throw new Error("Invalid export resource limits");
  }
  // Acquire ownership before cleanup is possible: EEXIST must never remove another file.
  const file = await open(destination, "wx", 0o600);
  let db: PoolClient | undefined,
    rowCount = 0,
    uncompressedBytes = 0,
    compressedBytes = 0;
  const digest = createHash("sha256");
  try {
    db = await pool.connect();
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.query("SET LOCAL statement_timeout='30000ms'");
    const snapshotAt = (
      await db.query("SELECT transaction_timestamp() AS snapshot_at")
    ).rows[0].snapshot_at as Date;
    const selected = readDataViewExportRows(db, tenantId, date, signal);
    async function* boundedRows() {
      for await (const row of selected) {
        if (++rowCount > limits.rows) throw new DataViewExportLimitError();
        yield row;
      }
    }
    const uncompressed = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        uncompressedBytes += chunk.byteLength;
        if (uncompressedBytes > limits.uncompressed) {
          callback(new DataViewExportLimitError());
          return;
        }
        callback(null, chunk);
      },
    });
    const compressed = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        compressedBytes += chunk.byteLength;
        if (compressedBytes > limits.compressed) {
          callback(new DataViewExportLimitError());
          return;
        }
        digest.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.from(dataViewCsv(boundedRows())),
      uncompressed,
      createGzip({ level: 6 }),
      compressed,
      file.createWriteStream(),
      { signal },
    );
    await db.query("COMMIT");
    return {
      rowCount,
      uncompressedBytes,
      compressedBytes,
      sha256: digest.digest("hex"),
      snapshotAt,
    };
  } catch (error) {
    if (db)
      try {
        await db.query("ROLLBACK");
      } catch {
        /* Preserve the generation failure. */
      }
    await rm(destination, { force: true });
    throw error;
  } finally {
    await file.close().catch(() => {});
    db?.release();
  }
}
