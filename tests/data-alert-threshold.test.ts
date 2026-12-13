import { describe, it, expect } from "vitest";
import {
  advanceThreshold,
  initialThresholdState,
  thresholdConfig,
  ALERT_THRESHOLD_METRICS,
  type ThresholdConfig,
  type ThresholdState,
  type AlertSample,
} from "../packages/data/src/alert-threshold.js";

const start = 100_000;
const config = (patch: Record<string, unknown> = {}): ThresholdConfig =>
  thresholdConfig({
    metric: "current-concurrent-viewers",
    threshold: 10,
    ...patch,
  });
const sample = (
  at: number,
  value: number | null = 12,
  averageConcurrentViewers: number | null = 12,
): AlertSample => ({
  at,
  value,
  concurrentViewers: 12,
  averageConcurrentViewers,
});
function sequence(
  c: ThresholdConfig,
  state = initialThresholdState(),
  from = start,
  to = start + 60_000,
  value: number | null = 12,
  audience: number | null = 12,
) {
  const transitions = [];
  for (let at = from; at <= to; at += 5000) {
    const step = advanceThreshold(c, state, sample(at, value, audience));
    state = step.state;
    if (step.transition) transitions.push(step.transition);
  }
  return { state, transitions };
}
describe("owned threshold state machine", () => {
  it("opens only after a full continuous interval and preserves the first crossing separately from detection", () => {
    const pending = sequence(config(), undefined, start, start + 55_000);
    expect(pending.transitions).toEqual([]);
    expect(pending.state.violationSince).toBe(start);
    const step = advanceThreshold(
      config(),
      pending.state,
      sample(start + 60_000, 15),
    );
    expect(step.transition).toMatchObject({
      type: "opened",
      startedAt: start,
      detectedAt: start + 60_000,
      value: 15,
    });
    expect(step.state.open).toMatchObject({
      startedAt: start,
      detectedAt: start + 60_000,
      valueOnOpen: 15,
      peakValue: 15,
    });
  });
  it("retains one active incident while values continue to violate", () => {
    const { state } = sequence(config());
    const step = advanceThreshold(config(), state, sample(start + 65_000, 30));
    expect(step.transition).toBeNull();
    expect(step.state.open?.peakValue).toBe(30);
  });
  it("preserves the peak from the pending interval in the opening evidence", () => {
    const c = config();
    let state = advanceThreshold(
      c,
      initialThresholdState(),
      sample(start, 50),
    ).state;
    const opened = sequence(c, state, start + 5000, start + 60_000, 12);
    expect(opened.state.open?.peakValue).toBe(50);
    expect(opened.transitions[0].peakValue).toBe(50);
  });
  it("requires the same persistence to recover and closes at the first healthy crossing", () => {
    const { state } = sequence(config());
    const recovered = sequence(
      config(),
      state,
      start + 65_000,
      start + 125_000,
      10,
    );
    expect(recovered.transitions).toEqual([
      expect.objectContaining({
        type: "closed",
        startedAt: start,
        resolvedAt: start + 65_000,
        detectedAt: start + 125_000,
        value: 10,
      }),
    ]);
    expect(recovered.state.open).toBeNull();
    expect(recovered.state.cooldownUntil).toBe(start + 185_000);
  });
  it("treats equality as healthy and applies strict below comparisons in the other direction", () => {
    expect(
      sequence(config(), undefined, start, start + 60_000, 10).transitions,
    ).toEqual([]);
    const below = config({ direction: "below" });
    expect(
      sequence(below, undefined, start, start + 60_000, 9).transitions[0].type,
    ).toBe("opened");
    expect(
      sequence(below, undefined, start, start + 60_000, 10).transitions,
    ).toEqual([]);
  });
  it("tracks the lowest observed value as peak for below incidents", () => {
    const c = config({ direction: "below" }),
      { state } = sequence(c, undefined, start, start + 60_000, 8);
    expect(
      advanceThreshold(c, state, sample(start + 65_000, 3)).state.open
        ?.peakValue,
    ).toBe(3);
  });
  it("does not count a missing point as continuous violation", () => {
    const { state } = sequence(config(), undefined, start, start + 55_000);
    const step = advanceThreshold(config(), state, sample(start + 65_000));
    expect(step.transition).toBeNull();
    expect(step.state.violationSince).toBe(start + 65_000);
  });
  it.each([null, 0, 2])(
    "holds an active incident and breaks recovery when mean audience is %s",
    (audience) => {
      const c = config({ minimum_concurrent_viewers: 2 }),
        { state } = sequence(c);
      const recovering = advanceThreshold(
        c,
        state,
        sample(start + 65_000, 0),
      ).state;
      const step = advanceThreshold(
        c,
        recovering,
        sample(start + 70_000, 0, audience),
      );
      expect(step.state.open).not.toBeNull();
      expect(step.state.recoverySince).toBeNull();
      expect(step.transition).toBeNull();
      expect(step.evaluation).toBe("insufficient_audience");
    },
  );
  it("uses the average audience gate rather than the instantaneous population", () => {
    let state = initialThresholdState();
    for (let at = start; at <= start + 60_000; at += 5000)
      state = advanceThreshold(
        config({ minimum_concurrent_viewers: 5 }),
        state,
        { at, value: 12, concurrentViewers: 1, averageConcurrentViewers: 6 },
      ).state;
    expect(state.open).not.toBeNull();
  });
  it("unknown metric values break pending and recovery without resolving an active incident", () => {
    const pending = sequence(config(), undefined, start, start + 55_000).state;
    expect(
      advanceThreshold(config(), pending, sample(start + 60_000, null)).state
        .violationSince,
    ).toBeNull();
    const opened = sequence(config()).state;
    const step = advanceThreshold(
      config(),
      opened,
      sample(start + 65_000, null),
    );
    expect(step.state.open).toEqual(opened.open);
    expect(step.evaluation).toBe("no_data");
  });
  it("a missing monitoring point during recovery restarts its interval", () => {
    const opened = sequence(config()).state;
    const recovering = sequence(
      config(),
      opened,
      start + 65_000,
      start + 120_000,
      0,
    ).state;
    const step = advanceThreshold(
      config(),
      recovering,
      sample(start + 130_000, 0),
    );
    expect(step.transition).toBeNull();
    expect(step.state.recoverySince).toBe(start + 130_000);
  });
  it("ignores duplicate and historical points including a corrected historical value", () => {
    const { state } = sequence(config());
    for (const at of [start, start + 60_000]) {
      const step = advanceThreshold(config(), state, sample(at, 0));
      expect(step.state).toEqual(state);
      expect(step.transition).toBeNull();
      expect(step.evaluation).toBe("ignored");
    }
  });
  it("enforces cooldown before starting a new pending interval", () => {
    const c = config(),
      opened = sequence(c).state;
    const closed = sequence(
      c,
      opened,
      start + 65_000,
      start + 125_000,
      0,
    ).state;
    const during = sequence(c, closed, start + 130_000, start + 180_000);
    expect(during.state.violationSince).toBeNull();
    expect(during.transitions).toEqual([]);
    const next = sequence(c, during.state, start + 185_000, start + 245_000);
    expect(next.transitions[0]).toMatchObject({
      type: "opened",
      startedAt: start + 185_000,
    });
  });
  it("allows zero cooldown, still requiring a fresh full interval", () => {
    const c = config({ cooldown_seconds: 0 }),
      opened = sequence(c).state;
    const closed = sequence(
      c,
      opened,
      start + 65_000,
      start + 125_000,
      0,
    ).state;
    expect(
      sequence(c, closed, start + 130_000, start + 185_000).transitions,
    ).toEqual([]);
    expect(
      sequence(c, closed, start + 130_000, start + 190_000).transitions,
    ).toHaveLength(1);
  });
  it("does not mutate configuration or prior persisted state", () => {
    const c = config(),
      { state } = sequence(c);
    const before = JSON.stringify(state),
      beforeConfig = JSON.stringify(c);
    advanceThreshold(c, state, sample(start + 65_000, 50));
    expect(JSON.stringify(state)).toBe(before);
    expect(JSON.stringify(c)).toBe(beforeConfig);
  });
  it("validates actual units and configuration bounds", () => {
    expect(config()).toMatchObject({
      direction: "above",
      interval_seconds: 60,
      minimum_concurrent_viewers: 0,
      cooldown_seconds: 60,
      severity: "alert",
    });
    expect(ALERT_THRESHOLD_METRICS).toHaveLength(6);
    expect(
      config({ metric: "current-rebuffering-percentage", threshold: 0.1 })
        .threshold,
    ).toBe(0.1);
    expect(
      config({
        metric: "current-average-bitrate",
        direction: "below",
        threshold: 500_000,
        interval_seconds: 3600,
        cooldown_seconds: 3600,
        severity: "warning",
      }).direction,
    ).toBe("below");
  });
  it.each([
    { metric: "private-score" },
    { threshold: -1 },
    { threshold: NaN },
    { threshold: Infinity },
    { threshold: "10" },
    { metric: "current-rebuffering-percentage", threshold: 1.1 },
    {
      metric: "playback-failure-percentage",
      direction: "below",
      threshold: 0.1,
    },
    { interval_seconds: 59 },
    { interval_seconds: 61 },
    { interval_seconds: 3605 },
    { cooldown_seconds: -5 },
    { cooldown_seconds: 1 },
    { minimum_concurrent_viewers: -1 },
    { minimum_concurrent_viewers: Infinity },
    { severity: "critical" },
    { direction: "sideways" },
    { unknown: true },
    { direction: null },
    { interval_seconds: null },
    { minimum_concurrent_viewers: null },
    { cooldown_seconds: null },
    { severity: null },
  ])("rejects unsupported configuration %j", (patch) =>
    expect(() => config(patch)).toThrow(),
  );
  it.each([-1, NaN, Infinity, 100_001])(
    "rejects invalid sample clocks %s",
    (at) =>
      expect(() =>
        advanceThreshold(config(), initialThresholdState(), sample(at)),
      ).toThrow(),
  );
  it("treats nonfinite/negative or impossible ratios as unknown, never healthy evidence", () => {
    const c = config({
        metric: "current-rebuffering-percentage",
        threshold: 0.1,
      }),
      state = sequence(c, undefined, start, start + 60_000, 0.2).state;
    for (const value of [NaN, Infinity, -1, 1.1]) {
      const step = advanceThreshold(c, state, sample(start + 65_000, value));
      expect(step.evaluation).toBe("no_data");
      expect(step.state.open).not.toBeNull();
      expect(step.transition).toBeNull();
    }
  });
});
