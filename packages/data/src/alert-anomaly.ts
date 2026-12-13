/** Explicitly owned statistical detector; no claim about Mux's private model. */
export const FAILURE_BUCKET_ALGORITHM = "orilla.failure-buckets.v1" as const;
export const FAILURE_BASELINE_LIMIT = 20_000;
export const FAILURE_BASELINE_MINIMUM = 1000;
export type FailureScope = "environment" | "title";
export interface FailureCounts {
  views: number;
  failures: number;
}
export interface WilsonBounds {
  lower: number;
  upper: number;
}
export interface FailureAssessment {
  algorithm: typeof FAILURE_BUCKET_ALGORITHM;
  state: "incomplete" | "warmup" | "normal" | "warning" | "alert";
  current_rate: number | null;
  baseline_rate: number | null;
  warning_threshold: number | null;
  alert_threshold: number | null;
}
export interface FailureBucketState extends FailureCounts {
  lastMemberSequence: number | null;
  startedAt: number | null;
  baseline: FailureCounts | null;
}
export interface FailureBucket extends FailureCounts {
  started_at: number;
  ended_at: number;
  baseline: FailureCounts;
  assessment: FailureAssessment;
}

function validateCounts(counts: FailureCounts, max = FAILURE_BASELINE_LIMIT) {
  if (
    !Number.isSafeInteger(counts.views) ||
    !Number.isSafeInteger(counts.failures) ||
    counts.views < 0 ||
    counts.views > max ||
    counts.failures < 0 ||
    counts.failures > counts.views
  )
    throw new Error("Invalid or unbounded failure bucket counts.");
}
function bucketSize(scope: FailureScope) {
  if (scope === "environment") return 1000;
  if (scope === "title") return 100;
  throw new Error("Invalid failure bucket scope.");
}

/** A known fatal phase is sufficient; a healthy view requires both phases known. */
export function classifyFailure(projection: unknown): boolean | null {
  if (!projection || typeof projection !== "object") return null;
  const view = projection as Record<string, unknown>;
  if (view.attempted !== true) return null;
  if (view.startupFailure === true || view.playbackFailure === true)
    return true;
  return view.startupFailure === false && view.playbackFailure === false
    ? false
    : null;
}

export function wilsonBounds(counts: FailureCounts, z: number): WilsonBounds {
  validateCounts(counts);
  if (!Number.isFinite(z) || z <= 0 || z > 10)
    throw new Error("Invalid Wilson confidence multiplier.");
  if (!counts.views) return { lower: 0, upper: 1 };
  const n = counts.views,
    rate = counts.failures / n,
    square = z * z;
  const denominator = 1 + square / n;
  const center = (rate + square / (2 * n)) / denominator;
  const spread =
    (z * Math.sqrt((rate * (1 - rate) + square / (4 * n)) / n)) / denominator;
  return {
    lower: Math.max(0, center - spread),
    upper: Math.min(1, center + spread),
  };
}

/** Small integer search (at most 1000) makes the reported trigger threshold exact. */
function triggerThreshold(
  size: number,
  baseline: FailureCounts,
  z: number,
  margin: number,
): number | null {
  const upper = wilsonBounds(baseline, z).upper,
    rate = baseline.failures / baseline.views;
  for (let failures = 0; failures <= size; failures++) {
    if (
      failures / size - rate + 1e-12 >= margin &&
      wilsonBounds({ views: size, failures }, z).lower > upper
    )
      return failures / size;
  }
  return null;
}

export function assessFailureBucket(
  scope: FailureScope,
  current: FailureCounts,
  baseline: FailureCounts,
): FailureAssessment {
  const size = bucketSize(scope);
  validateCounts(current, size);
  validateCounts(baseline);
  const result: FailureAssessment = {
    algorithm: FAILURE_BUCKET_ALGORITHM,
    state:
      current.views < size
        ? "incomplete"
        : baseline.views < FAILURE_BASELINE_MINIMUM
          ? "warmup"
          : "normal",
    current_rate: current.views ? current.failures / current.views : null,
    baseline_rate: baseline.views ? baseline.failures / baseline.views : null,
    warning_threshold: null,
    alert_threshold: null,
  };
  if (result.state !== "normal") return result;
  result.warning_threshold = triggerThreshold(size, baseline, 2, 0.01);
  result.alert_threshold = triggerThreshold(size, baseline, 3, 0.02);
  if (
    result.alert_threshold !== null &&
    result.current_rate! >= result.alert_threshold
  )
    result.state = "alert";
  else if (
    result.warning_threshold !== null &&
    result.current_rate! >= result.warning_threshold
  )
    result.state = "warning";
  return result;
}

export function initialFailureBucket(
  lastMemberSequence: number | null = null,
): FailureBucketState {
  return {
    views: 0,
    failures: 0,
    lastMemberSequence,
    startedAt: null,
    baseline: null,
  };
}

/** One frozen ledger member, retaining the baseline from before the bucket began. */
export function advanceFailureBucket(
  scope: FailureScope,
  previous: FailureBucketState,
  member: { sequence: number; at: number; failed: boolean },
  baseline: FailureCounts,
): { state: FailureBucketState; bucket: FailureBucket | null } {
  const size = bucketSize(scope);
  validateCounts(previous, size - 1);
  validateCounts(baseline);
  if (
    !Number.isSafeInteger(member.sequence) ||
    member.sequence <= 0 ||
    !Number.isSafeInteger(member.at) ||
    member.at < 0 ||
    typeof member.failed !== "boolean"
  )
    throw new Error("Invalid immutable failure bucket member.");
  if (
    previous.lastMemberSequence !== null &&
    member.sequence <= previous.lastMemberSequence
  )
    return { state: previous, bucket: null };
  const state: FailureBucketState = {
    views: previous.views + 1,
    failures: previous.failures + (member.failed ? 1 : 0),
    lastMemberSequence: member.sequence,
    startedAt: previous.startedAt ?? member.at,
    baseline: previous.baseline ? { ...previous.baseline } : { ...baseline },
  };
  if (state.views < size) return { state, bucket: null };
  const bucket: FailureBucket = {
    views: state.views,
    failures: state.failures,
    started_at: state.startedAt!,
    ended_at: member.at,
    baseline: state.baseline!,
    assessment: assessFailureBucket(scope, state, state.baseline!),
  };
  return { state: initialFailureBucket(member.sequence), bucket };
}
