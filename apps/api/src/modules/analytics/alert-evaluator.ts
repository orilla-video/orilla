import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import {
  advanceThreshold,
  thresholdConfig,
  type AlertSample,
  type ThresholdState,
} from "../../../../../packages/data/src/alert-threshold.js";
import { readMonitoring } from "./monitoring.js";
import {
  recordAlertTransition,
  type AlertRuleConfiguration,
} from "./alert-transitions.js";
import {
  addPendingPopulation,
  addIncidentPopulation,
} from "./alert-population.js";

type SourcePoint = {
  date: string;
  value: number | null;
  concurrent_viewers: number;
  population_ids: string[];
};

/** Bounded, transactional evaluator. A crash rolls state, incident and outbox back together. */
export async function evaluateDataAlertRules(
  now = Date.now(),
  limit = 8,
): Promise<{ evaluated: number; failed: number }> {
  if (
    !Number.isSafeInteger(now) ||
    now < 20_000 ||
    now > 8_640_000_000_000_000 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 8
  )
    throw new Error("Invalid alert evaluation clock or batch limit.");
  const watermark = Math.floor((now - 20_000) / 5000) * 5000;
  const totals = { evaluated: 0, failed: 0 };
  for (let i = 0; i < limit; i++) {
    const result = await transaction(async (db) => {
      await db.query("SET LOCAL statement_timeout='5000ms'");
      const due = await db.query(
        `SELECT * FROM data_alert_rules WHERE enabled AND deleted_at IS NULL
        AND next_eval_at<=$1 ORDER BY next_eval_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [new Date(now)],
      );
      if (!due.rowCount) return "empty";
      const rule = due.rows[0];
      await db.query("SAVEPOINT evaluate_alert");
      let stage: "configuration" | "source" | "publication" = "configuration";
      try {
        const configuration = rule.configuration as AlertRuleConfiguration;
        const {
          name: _name,
          filters,
          webhook_endpoint_ids: _destinations,
          ...rawThreshold
        } = configuration;
        const config = thresholdConfig(rawThreshold);
        if (
          !Array.isArray(filters) ||
          filters.some((filter) => typeof filter !== "string") ||
          filters.length > 20 ||
          !Array.isArray(configuration.webhook_endpoint_ids) ||
          configuration.webhook_endpoint_ids.length > 10
        )
          throw new Error("Invalid persisted alert configuration.");
        let state = rule.state as ThresholdState;
        stage = "source";
        const params = new URLSearchParams({
          timestamp: String(Math.max(0, watermark - 120_000) / 1000),
        });
        for (const filter of filters) params.append("filters[]", filter);
        const source = await readMonitoring(
          "/monitoring?" + params,
          rule.tenant_id,
          config.metric,
          false,
          watermark,
          db,
          true,
        );
        const points = source.data as SourcePoint[];
        const byTime = new Map(
          points.map((point) => [Date.parse(point.date), point]),
        );
        // On first evaluation or an outage, start now. Never infer continuous crossings during downtime.
        const previousAt = state.lastSampleAt;
        const first = Math.max(
          rule.updated_at.getTime(),
          previousAt === null || watermark - previousAt > 60_000
            ? watermark
            : previousAt + 5000,
        );
        let lastSample: AlertSample | null = null;
        let lastEvaluation = "ignored";
        stage = "publication";
        for (
          let at = Math.ceil(first / 5000) * 5000;
          at <= watermark;
          at += 5000
        ) {
          const point = byTime.get(at);
          const audience = Array.from(
            { length: 12 },
            (_, index) => byTime.get(at - index * 5000)?.concurrent_viewers,
          );
          const average = audience.every(
            (value) =>
              typeof value === "number" && Number.isFinite(value) && value >= 0,
          )
            ? audience.reduce<number>((sum, value) => sum + value!, 0) / 12
            : null;
          const sample: AlertSample = {
            at,
            value: point?.value ?? null,
            concurrentViewers: point?.concurrent_viewers ?? null,
            averageConcurrentViewers: average,
            populationSize: point?.population_ids.length ?? 0,
          };
          const step = advanceThreshold(config, state, sample);
          if (!state.open) {
            if (
              step.evaluation !== "violating" ||
              (!step.transition &&
                step.state.violationSince !== state.violationSince)
            )
              await db.query(
                "DELETE FROM data_alert_pending_views WHERE rule_id=$1 AND tenant_id=$2",
                [rule.id, rule.tenant_id],
              );
            if (
              step.evaluation === "violating" &&
              (step.state.violationSince !== null ||
                step.transition?.type === "opened")
            )
              await addPendingPopulation(
                db,
                rule.tenant_id,
                rule.id,
                point?.population_ids ?? [],
              );
          } else if (step.evaluation === "violating")
            await addIncidentPopulation(
              db,
              rule.tenant_id,
              rule.id,
              point?.population_ids ?? [],
            );
          state = step.state;
          if (step.transition)
            await recordAlertTransition(db, {
              tenantId: rule.tenant_id,
              ruleId: rule.id,
              ruleVersion: rule.version,
              configuration,
              transition: step.transition,
              sample,
              processedAt: now,
            });
          lastSample = sample;
          lastEvaluation = step.evaluation;
        }
        if (lastSample && state.open)
          await db.query(
            `UPDATE data_incidents SET current_value=$3,peak_value=$4,sample=$5
            WHERE tenant_id=$1 AND rule_id=$2 AND status='open'`,
            [
              rule.tenant_id,
              rule.id,
              lastSample.value,
              state.open.peakValue,
              JSON.stringify(lastSample),
            ],
          );
        await db.query(
          `UPDATE data_alert_rules SET state=$2,last_evaluation=COALESCE($3::jsonb,last_evaluation),
          evaluation_error=NULL,next_eval_at=$4 WHERE id=$1`,
          [
            rule.id,
            JSON.stringify(state),
            lastSample
              ? JSON.stringify({
                  state: lastEvaluation,
                  sample: lastSample,
                  evaluated_at: new Date(now).toISOString(),
                })
              : null,
            new Date(now + 5000),
          ],
        );
        await db.query("RELEASE SAVEPOINT evaluate_alert");
        return "evaluated";
      } catch (error) {
        await db.query("ROLLBACK TO SAVEPOINT evaluate_alert");
        const code =
          stage === "configuration"
            ? "invalid_configuration"
            : [
                  "query_population_limit",
                  "query_cost_limit",
                  "population_count_limit",
                ].includes((error as { code?: string }).code ?? "")
              ? (error as { code: string }).code
              : "evaluation_failed";
        await db.query(
          "UPDATE data_alert_rules SET evaluation_error=$2,next_eval_at=$3 WHERE id=$1",
          [rule.id, code, new Date(now + 30_000)],
        );
        return "failed";
      }
    });
    if (result === "empty") break;
    totals[result === "failed" ? "failed" : "evaluated"]++;
  }
  return totals;
}
