/** Owned policies. These are Monitoring units, not Mux's private alert formulas. */
export const ALERT_THRESHOLD_METRICS = [
  { id: "current-concurrent-viewers", unit: "viewers", below: true },
  { id: "current-rebuffering-percentage", unit: "ratio", below: false },
  { id: "current-average-bitrate", unit: "bps", below: true },
  { id: "video-startup-failure-percentage", unit: "ratio", below: false },
  { id: "playback-failure-percentage", unit: "ratio", below: false },
  { id: "exits-before-video-start", unit: "ratio", below: false },
] as const;
export interface ThresholdConfig {
  metric: (typeof ALERT_THRESHOLD_METRICS)[number]["id"];
  direction: "above" | "below";
  threshold: number;
  interval_seconds: number;
  minimum_concurrent_viewers: number;
  cooldown_seconds: number;
  severity: "warning" | "alert";
}
export interface AlertSample {
  at: number;
  value: number | null;
  concurrentViewers: number | null;
  /** Twelve consecutive five-second CCV points, including this point. */
  averageConcurrentViewers: number | null;
  populationSize?: number;
}
export interface ThresholdOpen {
  startedAt: number;
  detectedAt: number;
  valueOnOpen: number;
  peakValue: number;
}
export interface ThresholdState {
  lastSampleAt: number | null;
  violationSince: number | null;
  violationPeak: number | null;
  recoverySince: number | null;
  cooldownUntil: number | null;
  open: ThresholdOpen | null;
}
export type ThresholdTransition = {
  type: "opened" | "closed";
  startedAt: number;
  detectedAt: number;
  resolvedAt: number | null;
  value: number;
  peakValue: number;
};
export interface ThresholdStep {
  state: ThresholdState;
  transition: ThresholdTransition | null;
  evaluation:
    | "ignored"
    | "no_data"
    | "insufficient_audience"
    | "cooldown"
    | "violating"
    | "healthy";
}

export function initialThresholdState(): ThresholdState {
  return {
    lastSampleAt: null,
    violationSince: null,
    violationPeak: null,
    recoverySince: null,
    cooldownUntil: null,
    open: null,
  };
}

function finiteNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
export function thresholdConfig(input: unknown): ThresholdConfig {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid threshold configuration.");
  const body = input as Record<string, unknown>;
  const allowed = [
    "metric",
    "direction",
    "threshold",
    "interval_seconds",
    "minimum_concurrent_viewers",
    "cooldown_seconds",
    "severity",
  ];
  if (Object.keys(body).some((key) => !allowed.includes(key)))
    throw new Error("Unsupported threshold configuration field.");
  if (Object.values(body).some((value) => value === null))
    throw new Error("Threshold configuration fields cannot be null.");
  const metric = ALERT_THRESHOLD_METRICS.find(
    (metric) => metric.id === body.metric,
  );
  const direction = body.direction ?? "above";
  const threshold = body.threshold;
  const interval = body.interval_seconds ?? 60;
  const audience = body.minimum_concurrent_viewers ?? 0;
  const cooldown = body.cooldown_seconds ?? 60;
  const severity = body.severity ?? "alert";
  if (
    !metric ||
    !["above", "below"].includes(String(direction)) ||
    (direction === "below" && !metric.below) ||
    !finiteNonnegative(threshold) ||
    (metric.unit === "ratio" && threshold > 1) ||
    !finiteNonnegative(audience) ||
    !finiteNonnegative(interval) ||
    !Number.isInteger(interval) ||
    interval < 60 ||
    interval > 3600 ||
    interval % 5 !== 0 ||
    !finiteNonnegative(cooldown) ||
    !Number.isInteger(cooldown) ||
    cooldown > 3600 ||
    cooldown % 5 !== 0 ||
    (severity !== "warning" && severity !== "alert")
  )
    throw new Error(
      "Invalid threshold metric, units, direction, interval, audience, cooldown or severity.",
    );
  return {
    metric: metric.id,
    direction: direction as ThresholdConfig["direction"],
    threshold,
    interval_seconds: interval,
    minimum_concurrent_viewers: audience,
    cooldown_seconds: cooldown,
    severity,
  };
}

/** Pure replay-safe transition. Clock gaps never count toward persistence. */
export function advanceThreshold(
  config: ThresholdConfig,
  previous: ThresholdState,
  sample: AlertSample,
): ThresholdStep {
  if (
    !Number.isSafeInteger(sample.at) ||
    sample.at < 0 ||
    sample.at % 5000 !== 0
  )
    throw new Error(
      "Alert samples require a nonnegative aligned five-second clock.",
    );
  if (previous.lastSampleAt !== null && sample.at <= previous.lastSampleAt)
    return { state: previous, transition: null, evaluation: "ignored" };
  const state: ThresholdState = {
    ...previous,
    open: previous.open ? { ...previous.open } : null,
    lastSampleAt: sample.at,
  };
  if (
    previous.lastSampleAt === null ||
    sample.at - previous.lastSampleAt !== 5000
  ) {
    state.violationSince = null;
    state.violationPeak = null;
    state.recoverySince = null;
  }
  const metric = ALERT_THRESHOLD_METRICS.find(
    (metric) => metric.id === config.metric,
  )!;
  const value = sample.value;
  if (!finiteNonnegative(value) || (metric.unit === "ratio" && value > 1)) {
    state.violationSince = state.recoverySince = null;
    state.violationPeak = null;
    return { state, transition: null, evaluation: "no_data" };
  }
  if (
    !finiteNonnegative(sample.averageConcurrentViewers) ||
    sample.averageConcurrentViewers <= config.minimum_concurrent_viewers
  ) {
    state.violationSince = state.recoverySince = null;
    state.violationPeak = null;
    return { state, transition: null, evaluation: "insufficient_audience" };
  }
  const violating =
    config.direction === "above"
      ? value > config.threshold
      : value < config.threshold;
  const evaluation = violating ? "violating" : "healthy";
  if (state.open) {
    state.open.peakValue =
      config.direction === "above"
        ? Math.max(state.open.peakValue, value)
        : Math.min(state.open.peakValue, value);
    if (violating) state.recoverySince = null;
    else {
      state.recoverySince ??= sample.at;
      if (sample.at - state.recoverySince >= config.interval_seconds * 1000) {
        const transition: ThresholdTransition = {
          type: "closed",
          startedAt: state.open.startedAt,
          detectedAt: sample.at,
          resolvedAt: state.recoverySince,
          value,
          peakValue: state.open.peakValue,
        };
        state.open = null;
        state.violationSince = state.recoverySince = null;
        state.violationPeak = null;
        state.cooldownUntil = sample.at + config.cooldown_seconds * 1000;
        return { state, transition, evaluation };
      }
    }
  } else if (state.cooldownUntil !== null && sample.at < state.cooldownUntil) {
    state.violationSince = null;
    state.violationPeak = null;
    return { state, transition: null, evaluation: "cooldown" };
  } else if (violating) {
    state.violationSince ??= sample.at;
    state.violationPeak =
      state.violationPeak === null
        ? value
        : config.direction === "above"
          ? Math.max(state.violationPeak, value)
          : Math.min(state.violationPeak, value);
    if (sample.at - state.violationSince >= config.interval_seconds * 1000) {
      state.open = {
        startedAt: state.violationSince,
        detectedAt: sample.at,
        valueOnOpen: value,
        peakValue: state.violationPeak,
      };
      state.violationSince = null;
      state.violationPeak = null;
      return {
        state,
        transition: {
          type: "opened",
          startedAt: state.open.startedAt,
          detectedAt: sample.at,
          resolvedAt: null,
          value,
          peakValue: state.open.peakValue,
        },
        evaluation,
      };
    }
  } else {
    state.violationSince = null;
    state.violationPeak = null;
  }
  return { state, transition: null, evaluation };
}
