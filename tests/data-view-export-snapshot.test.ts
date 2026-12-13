import { beforeAll, afterAll, beforeEach, it, expect } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { parseCsv } from "./helpers/parse-csv.js";
import { dataViewCsvRow } from "../packages/data/src/view-export-csv.js";
import type { MuxEvent } from "../packages/data/src/types.js";
import {
  writeDataViewExportSnapshot,
  readDataViewExportRows,
} from "../apps/worker/src/jobs/data-export-snapshot.js";

const tenant = randomUUID(),
  foreign = randomUUID(),
  keys = [randomUUID(), randomUUID()];
const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  time = Date.parse(day + "T12:00:00Z");
let dir: string;
async function view(environment = tenant, final = true, sdkId = randomUUID()) {
  const now = Date.now();
  await ingestData({
    metadata: { transmission_timestamp: now },
    events: [
      {
        env_key: environment === tenant ? keys[0] : keys[1],
        view_id: sdkId,
        view_sequence_number: 1,
        viewer_time: time,
        event: "play",
        video_id: "snapshot-video",
        video_title: 'Clase, "diaria"\nEspañol',
      },
      {
        env_key: environment === tenant ? keys[0] : keys[1],
        view_id: sdkId,
        view_sequence_number: 2,
        viewer_time: time + 2000,
        event: "viewend",
        view_watch_time: 2000,
        view_playing_time_ms_cumulative: 1900,
        view_time_to_first_frame: 100,
      },
    ],
  });
  if (final)
    await pool.query(
      "UPDATE data_views SET finalized_at=now(),correction_deadline_at=now()+interval '1 hour' WHERE tenant_id=$1 AND sdk_view_id=$2",
      [environment, sdkId],
    );
  return (
    await pool.query(
      "SELECT * FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [environment, sdkId],
    )
  ).rows[0];
}
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "data-view-export-snapshot-"));
  for (const [i, id] of [tenant, foreign].entries()) {
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data view export snapshot fixture')",
      [id],
    );
    await pool.query(
      "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
      [randomUUID(), id, keys[i]],
    );
  }
});
beforeEach(async () => {
  await pool.query("DELETE FROM data_views WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
});
afterAll(async () => {
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await rm(dir, { recursive: true, force: true });
  await pool.end();
});

it("writes a valid bounded gzip snapshot of only finalized attempted views in the selected UTC day and environment", async () => {
  const target = await view();
  await view(tenant, false);
  await view(foreign);
  const destination = join(dir, randomUUID() + ".csv.gz");
  const result = await writeDataViewExportSnapshot({
    tenantId: tenant,
    date: day,
    destination,
  });
  const bytes = await readFile(destination),
    csv = gunzipSync(bytes),
    [headers, cells] = parseCsv(csv.toString("utf8"));
  expect(result).toMatchObject({
    rowCount: 1,
    compressedBytes: bytes.length,
    uncompressedBytes: csv.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(result.snapshotAt).toBeInstanceOf(Date);
  const row = Object.fromEntries(headers.map((key, i) => [key, cells[i]]));
  expect(row).toMatchObject({
    view_id: target.id,
    environment_id: tenant,
    video_id: "snapshot-video",
    video_title: 'Clase, "diaria" Español',
    view_playing_time: "1900",
    watch_time: "2000",
  });
});

it("produces a valid header-only gzip for an eligible day with no completed views", async () => {
  const destination = join(dir, randomUUID() + ".csv.gz");
  const result = await writeDataViewExportSnapshot({
    tenantId: tenant,
    date: day,
    destination,
  });
  const rows = parseCsv(
    gunzipSync(await readFile(destination)).toString("utf8"),
  );
  expect(result.rowCount).toBe(0);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain("orilla_view_revision");
});

it("refuses to overwrite an existing destination and leaves its bytes intact", async () => {
  const destination = join(dir, randomUUID() + ".csv.gz");
  await writeFile(destination, "existing-bytes");
  await expect(
    writeDataViewExportSnapshot({ tenantId: tenant, date: day, destination }),
  ).rejects.toMatchObject({ code: "EEXIST" });
  expect(await readFile(destination, "utf8")).toBe("existing-bytes");
});

it.each([
  "dataExportMaxRows",
  "dataExportMaxUncompressedBytes",
  "dataExportMaxCompressedBytes",
] as const)(
  "fails %s explicitly and removes a partial gzip instead of publishing truncated data",
  async (field) => {
    await view();
    await view();
    const previous = config[field];
    config[field] = 1;
    const destination = join(dir, randomUUID() + ".csv.gz");
    try {
      await expect(
        writeDataViewExportSnapshot({
          tenantId: tenant,
          date: day,
          destination,
        }),
      ).rejects.toMatchObject({ code: "EXPORT_TOO_LARGE" });
      await expect(access(destination)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      config[field] = previous;
    }
  },
);

it("keeps later cursor batches on the same actual PostgreSQL snapshot while an accepted correction commits", async () => {
  const id = "ffffffff-ffff-ffff-ffff-ffffffffffff",
    sdkId = randomUUID();
  await pool.query(
    "INSERT INTO data_views(id,tenant_id,sdk_view_id,first_event_at,last_event_at,last_received_at) VALUES($1,$2,$3,now(),now(),now())",
    [id, tenant, sdkId],
  );
  const target = await view(tenant, true, sdkId);
  await pool.query(
    `INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,event_count,first_event_at,last_event_at,last_received_at,finalized_at,correction_deadline_at)
 SELECT ('00000000-0000-0000-0000-'||lpad(to_hex(i),12,'0'))::uuid,$1,'snapshot-clone-'||i,
 jsonb_set($2::jsonb,'{viewId}',to_jsonb('snapshot-clone-'||i)),2,$3,$3,now(),now(),now()+interval '1 hour' FROM generate_series(1,500) i`,
    [tenant, JSON.stringify(target.projection), new Date(time + 2000)],
  );
  const db = await pool.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const rows = readDataViewExportRows(db, tenant, day);
    const first = await rows.next();
    expect(first.done).toBe(false);
    await ingestData({
      metadata: { transmission_timestamp: Date.now() },
      events: [
        {
          env_key: keys[0],
          view_id: sdkId,
          view_sequence_number: 3,
          viewer_time: time + 3000,
          event: "viewend",
          view_playing_time_ms_cumulative: 2900,
          view_watch_time: 3000,
        },
      ],
    });
    let count = 1,
      last = first.value;
    for await (const row of rows) {
      last = row;
      count++;
    }
    expect(count).toBe(501);
    expect(last!.id).toBe(id);
    expect(last!.projection.playingTimeMs).toBe(1900);
    await db.query("COMMIT");
    expect(
      (
        await pool.query(
          "SELECT (projection->>'playingTimeMs')::int AS playing FROM data_views WHERE id=$1",
          [id],
        )
      ).rows[0].playing,
    ).toBe(2900);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

it.each([true, false])(
  "bounds database-to-worker payload for a permitted long error history while preserving selected CSV bytes (operational=%s)",
  async (operational) => {
    const id = randomUUID(),
      events: MuxEvent[] = [
        {
          event: "play",
          view_id: id,
          view_sequence_number: 1,
          viewer_time: time,
          video_id: "bounded-errors",
        },
      ];
    for (let i = 0; i < 900; i++)
      events.push({
        event: "error",
        view_id: id,
        view_sequence_number: i + 2,
        viewer_time: time + i + 1,
        player_error_code:
          i === 500 && operational ? "chosen-operational" : `warning-${i}`,
        player_error_message: "Permitted error metadata " + "x".repeat(480),
        player_error_severity: i === 500 && operational ? "fatal" : "warning",
      });
    events.push({
      event: "viewend",
      view_id: id,
      view_sequence_number: 902,
      viewer_time: time + 2000,
    });
    for (let offset = 0; offset < events.length; offset += 300)
      await ingestData({
        metadata: { transmission_timestamp: Date.now() },
        events: events
          .slice(offset, offset + 300)
          .map((event) => ({ ...event, env_key: keys[0] })),
      });
    await pool.query(
      "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1",
      [tenant],
    );
    const stored = (
      await pool.query("SELECT * FROM data_views WHERE tenant_id=$1", [tenant])
    ).rows[0];
    expect(stored.projection.errors).toHaveLength(900);
    expect(
      Buffer.byteLength(JSON.stringify(stored.projection)),
    ).toBeGreaterThan(500000);
    const expected = dataViewCsvRow({
      id: stored.id,
      tenantId: tenant,
      projection: stored.projection,
    });
    const db = await pool.connect();
    try {
      await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const rows = [];
      for await (const row of readDataViewExportRows(db, tenant, day))
        rows.push(row);
      expect(rows).toHaveLength(1);
      // Bound the actual cursor payload before CSV byte limits apply, without allocating hundreds of megabytes in this regression.
      expect(Buffer.byteLength(JSON.stringify(rows[0]))).toBeLessThan(32768);
      expect(dataViewCsvRow(rows[0])).toBe(expected);
      expect(parseCsv(expected)[0]).toContain(
        operational ? "chosen-operational" : "warning-0",
      );
      await db.query("COMMIT");
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  },
);
