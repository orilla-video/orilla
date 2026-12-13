import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import {
  advanceFailureBucket,
  initialFailureBucket,
  FAILURE_BASELINE_LIMIT,
  type FailureBucketState,
  type FailureBucket,
  type FailureScope,
} from "../../../../../packages/data/src/alert-anomaly.js";
import {
  closeAlertIncident,
  recordAlertTransition,
  type AnomalyIncidentConfiguration,
} from "./alert-transitions.js";

type Stream = {
  id: string;
  scope: FailureScope;
  title: string;
  active: boolean;
  state: FailureBucketState;
  last_member_at: Date | null;
  last_bucket_at: Date | null;
  last_bucket: FailureBucket | null;
  completed_buckets: string | number;
  created_at: Date;
};
const DAY = 86_400_000;
const streamKey = (scope: FailureScope, title: string) =>
  JSON.stringify([scope, title]);
const sourceFailure = `CASE WHEN v.projection->'startupFailure'='true'::jsonb OR v.projection->'playbackFailure'='true'::jsonb THEN true
  WHEN v.projection->'startupFailure'='false'::jsonb AND v.projection->'playbackFailure'='false'::jsonb THEN false ELSE NULL END`;

/** Opt-in, bounded known-result ledger. Unknown views remain eligible for later correction. */
export async function evaluateDataAnomalies(
  now = Date.now(),
): Promise<{ environments: number; views: number; failed: number }> {
  if (!Number.isSafeInteger(now) || now < 0 || now > 8_640_000_000_000_000)
    throw new Error("Invalid anomaly evaluation clock.");
  const totals = { environments: 0, views: 0, failed: 0 };
  for (let index = 0; index < 4; index++) {
    const result = await transaction(async (db) => {
      await db.query("SET LOCAL statement_timeout='5000ms'");
      const due = (
        await db.query(
          `SELECT * FROM data_anomaly_settings WHERE enabled AND next_eval_at<=$1
        ORDER BY next_eval_at,tenant_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [new Date(now)],
        )
      ).rows[0];
      if (!due) return null;
      await db.query("SAVEPOINT anomaly_evaluation");
      try {
        const tenant = due.tenant_id;
        // Presence only, not an unbounded count. The transaction's 5s timeout
        // keeps coverage inspection bounded; failure retains the prior snapshot.
        const unknown = (
          await db.query(
            `SELECT EXISTS(SELECT 1 FROM data_views v
          WHERE v.tenant_id=$1 AND v.finalized_at IS NOT NULL AND v.finalized_at<=$2 AND v.created_at>=$3
          AND v.projection->'attempted'='true'::jsonb AND (${sourceFailure}) IS NULL
          AND NOT EXISTS(SELECT 1 FROM data_anomaly_views m WHERE m.tenant_id=$1 AND m.view_id=v.id)) AS pending`,
            [tenant, new Date(now), new Date(Math.max(0, now - 30 * DAY))],
          )
        ).rows[0].pending as boolean;
        // Never reprocess a retained source whose immutable membership already exists.
        const source = (
          await db.query(
            `SELECT v.id,v.projection#>>'{attributes,video_title}' AS title,${sourceFailure} AS failed
          FROM data_views v WHERE v.tenant_id=$1 AND v.finalized_at IS NOT NULL AND v.finalized_at<=$2
          AND v.created_at>=$3 AND v.projection->'attempted'='true'::jsonb AND (${sourceFailure}) IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM data_anomaly_views m WHERE m.tenant_id=$1 AND m.view_id=v.id)
          ORDER BY v.finalized_at,v.id LIMIT 201`,
            [tenant, new Date(now), new Date(Math.max(0, now - 30 * DAY))],
          )
        ).rows as Array<{ id: string; title: string | null; failed: boolean }>;
        const batch = source.slice(0, 200);
        const streams = (
          await db.query(
            `SELECT * FROM data_anomaly_streams WHERE tenant_id=$1
          AND (active OR (scope='title' AND title=ANY($2::text[]))) FOR UPDATE`,
            [
              tenant,
              batch.flatMap((view) =>
                view.title === null ? [] : [view.title],
              ),
            ],
          )
        ).rows as Stream[];
        const map = new Map(
          streams.map((stream) => [
            streamKey(stream.scope, stream.title),
            stream,
          ]),
        );
        for (const stream of streams) {
          if (
            (stream.last_bucket_at ?? stream.created_at).getTime() <=
            now - 8 * DAY
          )
            await closeAlertIncident(
              db,
              tenant,
              stream.id,
              now,
              "inactive",
              "expired",
            );
          if (
            (stream.last_member_at ?? stream.created_at).getTime() <=
            now - 8 * DAY
          ) {
            stream.state = initialFailureBucket(
              stream.state.lastMemberSequence,
            );
            if (stream.scope === "title") stream.active = false;
          }
        }
        let activeTitles = streams.filter(
          (stream) => stream.scope === "title" && stream.active,
        ).length;
        let skipped = 0;
        const baseline = (
          await db.query(
            `SELECT failed FROM data_anomaly_views WHERE tenant_id=$1 AND consumed_at>=$2
          ORDER BY ordinal DESC LIMIT ${FAILURE_BASELINE_LIMIT}`,
            [tenant, new Date(Math.max(0, now - 30 * DAY))],
          )
        ).rows
          .map((row) => row.failed as boolean)
          .reverse();
        let baselineFailures = baseline.filter(Boolean).length;
        const getStream = (
          scope: FailureScope,
          title: string,
        ): Stream | null => {
          const key = streamKey(scope, title);
          let stream = map.get(key);
          if (stream?.active) return stream;
          if (scope === "title" && activeTitles >= 256) return null;
          if (scope === "title") activeTitles++;
          if (stream) {
            stream.active = true;
            stream.state = initialFailureBucket(
              stream.state.lastMemberSequence,
            );
            stream.last_bucket_at = null;
            stream.last_bucket = null;
            stream.created_at = new Date(now);
          } else {
            stream = {
              id: randomUUID(),
              scope,
              title,
              active: true,
              state: initialFailureBucket(),
              last_member_at: null,
              last_bucket_at: null,
              last_bucket: null,
              completed_buckets: 0,
              created_at: new Date(now),
            };
            map.set(key, stream);
          }
          return stream;
        };
        for (const view of batch) {
          const environment = getStream("environment", "")!;
          const title =
            view.title === null ? null : getStream("title", view.title);
          const omitted = view.title !== null && title === null;
          if (omitted) skipped++;
          const member = (
            await db.query(
              `INSERT INTO data_anomaly_views(tenant_id,view_id,failed,title,skipped_title,consumed_at)
            VALUES($1,$2,$3,$4,$5,$6) RETURNING ordinal`,
              [
                tenant,
                view.id,
                view.failed,
                view.title,
                omitted,
                new Date(now),
              ],
            )
          ).rows[0];
          const sequence = Number(member.ordinal);
          if (!Number.isSafeInteger(sequence))
            throw new Error(
              "Anomaly ledger ordinal exceeds supported integer precision.",
            );
          const history = {
            views: baseline.length,
            failures: baselineFailures,
          };
          for (const stream of title ? [environment, title] : [environment]) {
            const step = advanceFailureBucket(
              stream.scope,
              stream.state,
              { sequence, at: now, failed: view.failed },
              history,
            );
            stream.state = step.state;
            stream.last_member_at = new Date(now);
            if (step.bucket) {
              stream.last_bucket = step.bucket;
              stream.last_bucket_at = new Date(now);
              stream.completed_buckets = Number(stream.completed_buckets) + 1;
              await publishBucket(
                db,
                tenant,
                due.version,
                due.webhook_endpoint_ids,
                stream,
                step.bucket,
                now,
              );
            }
          }
          baseline.push(view.failed);
          if (view.failed) baselineFailures++;
          if (baseline.length > FAILURE_BASELINE_LIMIT && baseline.shift())
            baselineFailures--;
        }
        for (const stream of map.values())
          await db.query(
            `INSERT INTO data_anomaly_streams(id,tenant_id,scope,title,active,state,last_member_at,last_bucket_at,last_bucket,completed_buckets,created_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(tenant_id,scope,title) DO UPDATE SET
            active=EXCLUDED.active,state=EXCLUDED.state,last_member_at=EXCLUDED.last_member_at,
            last_bucket_at=EXCLUDED.last_bucket_at,last_bucket=EXCLUDED.last_bucket,completed_buckets=EXCLUDED.completed_buckets,created_at=EXCLUDED.created_at`,
            [
              stream.id,
              tenant,
              stream.scope,
              stream.title,
              stream.active,
              JSON.stringify(stream.state),
              stream.last_member_at,
              stream.last_bucket_at,
              stream.last_bucket ? JSON.stringify(stream.last_bucket) : null,
              stream.completed_buckets,
              stream.created_at,
            ],
          );
        await db.query(
          `DELETE FROM data_anomaly_views WHERE ordinal IN (SELECT ordinal FROM data_anomaly_views
          WHERE tenant_id=$1 AND consumed_at<$2 ORDER BY ordinal LIMIT 1000)`,
          [tenant, new Date(Math.max(0, now - 31 * DAY))],
        );
        await db.query(
          `UPDATE data_anomaly_settings SET next_eval_at=$2,evaluated_at=$3,evaluation_error=NULL,has_more=$4,
          title_capacity_exceeded=$5,consumed_views=consumed_views+$6,skipped_title_views=skipped_title_views+$7,
          unknown_outcomes_pending=$8 WHERE tenant_id=$1`,
          [
            tenant,
            new Date(now + 5000),
            new Date(now),
            source.length > 200,
            skipped > 0 || (due.title_capacity_exceeded && activeTitles >= 256),
            batch.length,
            skipped,
            unknown,
          ],
        );
        return { views: batch.length, failed: false };
      } catch {
        await db.query("ROLLBACK TO SAVEPOINT anomaly_evaluation");
        await db.query(
          "UPDATE data_anomaly_settings SET evaluation_error=$2,next_eval_at=$3 WHERE tenant_id=$1",
          [due.tenant_id, "evaluation_failed", new Date(now + 30_000)],
        );
        return { views: 0, failed: true };
      }
    });
    if (result === null) break;
    if (result.failed) totals.failed++;
    else {
      totals.environments++;
      totals.views += result.views;
    }
  }
  return totals;
}

async function publishBucket(
  db: PoolClient,
  tenant: string,
  version: number,
  destinations: string[],
  stream: Stream,
  bucket: FailureBucket,
  now: number,
) {
  if (
    bucket.assessment.state === "warmup" ||
    bucket.assessment.state === "incomplete"
  )
    return;
  const current = (
    await db.query(
      "SELECT * FROM data_incidents WHERE tenant_id=$1 AND rule_id=$2 AND status='open'",
      [tenant, stream.id],
    )
  ).rows[0];
  const value = bucket.assessment.current_rate!;
  const sample = {
    at: now,
    value,
    concurrentViewers: null,
    averageConcurrentViewers: null,
    populationSize: bucket.views,
  };
  const evidence = { ...bucket };
  if (bucket.assessment.state === "normal") {
    if (current)
      await recordAlertTransition(db, {
        tenantId: tenant,
        ruleId: stream.id,
        ruleVersion: version,
        configuration: current.configuration,
        kind: "anomaly",
        evidence,
        sample,
        processedAt: now,
        transition: {
          type: "closed",
          startedAt: current.started_at.getTime(),
          detectedAt: now,
          resolvedAt: bucket.started_at,
          value,
          peakValue: current.peak_value,
        },
      });
    return;
  }
  if (current) {
    await db.query(
      `UPDATE data_incidents SET current_value=$3,peak_value=GREATEST(peak_value,$3),sample=$4,evidence=$5,
      severity=CASE WHEN severity='alert' OR $6='alert' THEN 'alert' ELSE 'warning' END,
      observed_views=observed_views+$7,known_failed_views=known_failed_views+$8
      WHERE tenant_id=$1 AND id=$2`,
      [
        tenant,
        current.id,
        value,
        JSON.stringify(sample),
        JSON.stringify(evidence),
        bucket.assessment.state,
        bucket.views,
        bucket.failures,
      ],
    );
    return;
  }
  const severity = bucket.assessment.state;
  const configuration: AnomalyIncidentConfiguration = {
    name:
      stream.scope === "environment"
        ? "Environment failure anomalies"
        : `Failure anomalies: ${stream.title}`,
    metric: "failure_rate",
    algorithm: bucket.assessment.algorithm,
    scope: stream.scope,
    title: stream.scope === "title" ? stream.title : null,
    baseline: bucket.baseline,
    threshold: (severity === "alert"
      ? bucket.assessment.alert_threshold
      : bucket.assessment.warning_threshold)!,
    severity,
    webhook_endpoint_ids: destinations,
  };
  await recordAlertTransition(db, {
    tenantId: tenant,
    ruleId: stream.id,
    ruleVersion: version,
    configuration,
    kind: "anomaly",
    evidence,
    sample,
    processedAt: now,
    transition: {
      type: "opened",
      startedAt: bucket.started_at,
      detectedAt: now,
      resolvedAt: null,
      value,
      peakValue: value,
    },
  });
}
