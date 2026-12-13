import { createHash, createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { decodeMuxPacket } from "../../../../../packages/data/src/mux-codec.js";
import {
  DATA_LIMITS,
  DataInputError,
  type MuxEvent,
} from "../../../../../packages/data/src/types.js";
import { eventIdentity } from "../../../../../packages/data/src/projection.js";
import { apiError } from "../../shared/auth.js";
import { lockDataView, updateDataProjection } from "./views.js";
import {
  exportDaysForChange,
  invalidateViewExportDays,
  type ExportDayInvalidation,
} from "./export-state.js";

const selectedSchemaVersion = 3;
const newSubviewFields = [
  "video_source_fps",
  "video_source_codec",
  "video_source_rendition_name",
  "player_playback_mode",
] as const;
const retentionMs = 30 * 86_400_000;
function normalizedEvent(event: MuxEvent, tenant: string): MuxEvent {
  const copy = { ...event };
  if (copy.viewer_user_id)
    copy.viewer_user_id = createHmac("sha256", config.signingSecret)
      .update("data-viewer\0" + tenant + "\0" + copy.viewer_user_id)
      .digest("hex");
  return copy;
}

export async function ingestData(input: unknown): Promise<void> {
  const packet = decodeMuxPacket(input);
  const received = Date.now();
  // Client clock offset cancels out; packet-local age remains bounded. Never persist arbitrary future dates.
  if (
    packet.events.some(
      (event) =>
        packet.transmittedAt - event.viewer_time > retentionMs ||
        event.viewer_time - packet.transmittedAt > 5_000 ||
        (typeof event.view_start === "number" &&
          (event.view_start - event.viewer_time > 5_000 ||
            event.viewer_time - event.view_start > retentionMs)),
    )
  )
    throw new DataInputError(
      "Analytics event time is outside the accepted window",
    );
  await transaction(async (db) => {
    const key = (
      await db.query(
        "SELECT tenant_id FROM data_collection_keys WHERE collection_key=$1 AND revoked_at IS NULL FOR SHARE",
        [packet.collectionKey],
      )
    ).rows[0];
    if (!key)
      throw apiError(
        401,
        "invalid_collection_key",
        "Invalid analytics collection key.",
      );
    const groups = new Map<string, MuxEvent[]>();
    for (const event of packet.events) {
      const selected = normalizedEvent(event, key.tenant_id);
      const events = groups.get(event.view_id) ?? [];
      events.push(selected);
      groups.set(event.view_id, events);
    }
    let inserted = 0;
    const exportChanges: ExportDayInvalidation[] = [];
    for (const sdkViewId of [...groups.keys()].sort()) {
      const view = await lockDataView(db, key.tenant_id, sdkViewId, received);
      let added = 0;
      let rangeBytes = Number(view.range_bytes);
      for (const event of groups.get(sdkViewId)!) {
        const hash = createHash("sha256")
          .update(eventIdentity(event))
          .digest("hex");
        const prior = (
          await db.query(
            "SELECT payload_hash,selected_schema_version FROM data_events WHERE view_id=$1 AND sequence=$2",
            [view.id, event.view_sequence_number],
          )
        ).rows[0];
        if (prior) {
          let legacyMatch = false;
          if (
            prior.payload_hash !== hash &&
            prior.selected_schema_version < selectedSchemaVersion
          ) {
            const legacy = { ...event };
            if (prior.selected_schema_version < 2)
              for (const field of newSubviewFields) delete legacy[field];
            if (prior.selected_schema_version < 3) delete legacy.video_cdn;
            legacyMatch =
              prior.payload_hash ===
              createHash("sha256").update(eventIdentity(legacy)).digest("hex");
          }
          // A legacy retry may contain fields the old collector discarded.
          // Acknowledge the old immutable payload; never recover or rewrite it.
          if (prior.payload_hash !== hash && !legacyMatch)
            throw apiError(
              409,
              "sequence_conflict",
              "Conflicting analytics sequence.",
            );
          continue;
        }
        // Detect quiet finalization even if maintenance has not run yet. Keep prior historical visibility.
        if (
          !view.finalized_at &&
          received - view.last_received_at.getTime() >= 60_000
        ) {
          view.finalized_at = new Date(
            view.last_received_at.getTime() + 60_000,
          );
          view.correction_deadline_at = new Date(
            view.finalized_at.getTime() + 3_600_000,
          );
          await db.query(
            "UPDATE data_views SET finalized_at=$2,correction_deadline_at=$3 WHERE id=$1",
            [view.id, view.finalized_at, view.correction_deadline_at],
          );
        }
        if (
          view.correction_deadline_at &&
          received > view.correction_deadline_at.getTime()
        )
          throw apiError(
            409,
            "view_closed",
            "The analytics correction window has closed.",
          );
        const occurred =
          received - Math.max(0, packet.transmittedAt - event.viewer_time);
        if (typeof event.video_playback_range === "string")
          rangeBytes += Buffer.byteLength(event.video_playback_range);
        if (rangeBytes > DATA_LIMITS.viewPlaybackRangeBytes)
          throw apiError(
            413,
            "view_range_limit",
            "Analytics view playback-range budget reached.",
          );
        await db.query(
          `INSERT INTO data_events(view_id,tenant_id,sequence,payload,payload_hash,client_time,transmitted_at,occurred_at,received_at,selected_schema_version)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            view.id,
            key.tenant_id,
            event.view_sequence_number,
            JSON.stringify(event),
            hash,
            event.viewer_time,
            packet.transmittedAt,
            new Date(occurred),
            new Date(received),
            selectedSchemaVersion,
          ],
        );
        added++;
      }
      if (view.event_count + added > DATA_LIMITS.viewEvents)
        throw apiError(
          429,
          "view_event_limit",
          "Analytics view event limit reached.",
        );
      if (added) {
        const projection = await updateDataProjection(db, view.id);
        for (const date of exportDaysForChange(view.projection, projection))
          exportChanges.push({ tenantId: key.tenant_id, date });
      }
      inserted += added;
    }
    await invalidateViewExportDays(db, exportChanges);
    if (inserted) {
      if (
        !Number.isSafeInteger(config.dataDailyEventBudget) ||
        config.dataDailyEventBudget < 1
      )
        throw apiError(
          503,
          "collector_configuration",
          "Analytics event budget is not configured.",
        );
      const budget = await db.query(
        `INSERT INTO data_ingest_budgets(tenant_id,day,events) SELECT $1::uuid,$2::date,$3::integer WHERE $3::integer<=$4::integer
        ON CONFLICT(tenant_id,day) DO UPDATE SET events=data_ingest_budgets.events+EXCLUDED.events
        WHERE data_ingest_budgets.events+EXCLUDED.events<=$4 RETURNING events`,
        [
          key.tenant_id,
          new Date(received).toISOString().slice(0, 10),
          inserted,
          config.dataDailyEventBudget,
        ],
      );
      if (!budget.rowCount)
        throw apiError(
          429,
          "daily_event_limit",
          "Analytics daily event budget reached.",
        );
    }
  });
}

export async function dataCollectorRoutes(app: FastifyInstance) {
  app.post(
    "/",
    {
      bodyLimit: DATA_LIMITS.payloadBytes,
      schema: { security: [], tags: ["Owned Data collector"] },
    },
    async (req, reply) => {
      let input: unknown = req.body;
      if (typeof input === "string") {
        try {
          input = JSON.parse(input);
        } catch {
          throw new DataInputError("Invalid analytics JSON");
        }
      }
      await ingestData(input);
      return reply.header("Cache-Control", "no-store").code(204).send();
    },
  );
}
