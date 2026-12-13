import { pool, transaction } from "../packages/core/infrastructure/db.js";
const [environmentId, eventId, endpointId] = process.argv.slice(2);
if (!environmentId || !eventId || !endpointId)
  throw new Error(
    "Usage: pnpm webhook:replay <environment UUID> <event UUID> <endpoint ID>",
  );
try {
  const result = await transaction(async (db) => {
    const e = await db.query(
      "SELECT 1 FROM webhook_events WHERE id=$1 AND tenant_id=$2",
      [eventId, environmentId],
    );
    const w = await db.query(
      "SELECT 1 FROM webhook_endpoints WHERE id=$1 AND tenant_id=$2 AND enabled",
      [endpointId, environmentId],
    );
    if (!e.rowCount || !w.rowCount)
      throw new Error(
        "Event or enabled endpoint not found in this environment.",
      );
    return db.query(
      `INSERT INTO webhook_deliveries(event_id,endpoint_id) VALUES($1,$2)
      ON CONFLICT(event_id,endpoint_id) DO UPDATE SET attempts=0,delivered_at=NULL,next_attempt_at=now(),last_error=NULL,last_status=NULL RETURNING id`,
      [eventId, endpointId],
    );
  });
  console.log(
    `Replay queued as delivery ${result.rows[0].id}; existing attempt history retained.`,
  );
} finally {
  await pool.end();
}
