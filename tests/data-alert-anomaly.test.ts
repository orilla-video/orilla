import { describe, it, expect } from "vitest";
import {
  wilsonBounds,
  assessFailureBucket,
  classifyFailure,
  advanceFailureBucket,
  initialFailureBucket,
  type FailureCounts,
} from "../packages/data/src/alert-anomaly.js";

describe("orilla.failure-buckets.v1", () => {
  it("classifies only attempted views with a known fatal result", () => {
    expect(
      classifyFailure({
        attempted: true,
        startupFailure: true,
        playbackFailure: null,
      }),
    ).toBe(true);
    expect(
      classifyFailure({
        attempted: true,
        startupFailure: null,
        playbackFailure: true,
      }),
    ).toBe(true);
    expect(
      classifyFailure({
        attempted: true,
        startupFailure: false,
        playbackFailure: false,
      }),
    ).toBe(false);
    for (const projection of [
      null,
      {},
      { attempted: false, startupFailure: true },
      { attempted: true, startupFailure: false, playbackFailure: null },
      { attempted: true, startupFailure: "true", playbackFailure: false },
    ])
      expect(classifyFailure(projection)).toBeNull();
  });
  it("Wilson intervals stay meaningful at zero and full failure without fabricated certainty", () => {
    expect(wilsonBounds({ views: 0, failures: 0 }, 3)).toEqual({
      lower: 0,
      upper: 1,
    });
    const none = wilsonBounds({ views: 100, failures: 0 }, 3),
      all = wilsonBounds({ views: 100, failures: 100 }, 3);
    expect(none.lower).toBeCloseTo(0);
    expect(none.upper).toBeCloseTo(9 / 109);
    expect(all.lower).toBeCloseTo(100 / 109);
    expect(all.upper).toBeCloseTo(1);
  });
  it("an incomplete bucket or baseline cold start never means healthy recovery", () => {
    expect(
      assessFailureBucket(
        "title",
        { views: 99, failures: 90 },
        { views: 1000, failures: 0 },
      ).state,
    ).toBe("incomplete");
    expect(
      assessFailureBucket(
        "title",
        { views: 100, failures: 90 },
        { views: 999, failures: 0 },
      ).state,
    ).toBe("warmup");
  });
  it("distinguishes a severe outlier from normal traffic with explicit owned statistical evidence", () => {
    const baseline = { views: 1000, failures: 10 };
    const abnormal = assessFailureBucket(
      "title",
      { views: 100, failures: 30 },
      baseline,
    );
    expect(abnormal).toMatchObject({
      algorithm: "orilla.failure-buckets.v1",
      state: "alert",
      current_rate: 0.3,
      baseline_rate: 0.01,
    });
    expect(abnormal.alert_threshold).toBeLessThanOrEqual(0.3);
    expect(
      assessFailureBucket("title", { views: 100, failures: 1 }, baseline).state,
    ).toBe("normal");
  });
  it("has a real warning region separate from alert", () => {
    const baseline = { views: 20_000, failures: 200 };
    const warning = Array.from({ length: 100 }, (_, failures) =>
      assessFailureBucket("title", { views: 100, failures }, baseline),
    ).find((result) => result.state === "warning");
    expect(warning).toBeDefined();
    expect(warning!.warning_threshold).toBeLessThanOrEqual(
      warning!.current_rate!,
    );
    expect(warning!.alert_threshold).toBeGreaterThan(warning!.current_rate!);
  });
  it("does not signal statistically significant but smaller than one percentage point changes", () => {
    expect(
      assessFailureBucket(
        "environment",
        { views: 1000, failures: 9 },
        { views: 20_000, failures: 0 },
      ).state,
    ).toBe("normal");
  });
  it("does not fabricate a reachable threshold for a baseline already at full failure", () => {
    const result = assessFailureBucket(
      "title",
      { views: 100, failures: 100 },
      { views: 1000, failures: 1000 },
    );
    expect(result.state).toBe("normal");
    expect(result.warning_threshold).toBeNull();
    expect(result.alert_threshold).toBeNull();
  });
  it.each([
    [
      { views: -1, failures: 0 },
      { views: 1000, failures: 0 },
    ],
    [
      { views: 101, failures: 0 },
      { views: 1000, failures: 0 },
    ],
    [
      { views: 100, failures: 101 },
      { views: 1000, failures: 0 },
    ],
    [
      { views: 100, failures: 0 },
      { views: 20_001, failures: 0 },
    ],
    [
      { views: 100, failures: 0 },
      { views: 1000, failures: NaN },
    ],
    [
      { views: 100, failures: 0 },
      { views: 1000.5, failures: 0 },
    ],
  ])("rejects impossible or unbounded counts %j %j", (current, baseline) =>
    expect(() => assessFailureBucket("title", current, baseline)).toThrow(),
  );
  it("requires exact 1000-view environment buckets instead of treating titles as environments", () => {
    expect(
      assessFailureBucket(
        "environment",
        { views: 100, failures: 30 },
        { views: 1000, failures: 10 },
      ).state,
    ).toBe("incomplete");
    expect(
      assessFailureBucket(
        "environment",
        { views: 1000, failures: 300 },
        { views: 1000, failures: 10 },
      ).state,
    ).toBe("alert");
  });
  it("freezes the baseline and timestamps from the first member and emits one complete bucket", () => {
    let state = initialFailureBucket();
    let completed = 0;
    for (let sequence = 1; sequence <= 100; sequence++) {
      const baseline: FailureCounts =
        sequence === 1
          ? { views: 1000, failures: 10 }
          : { views: 20_000, failures: 15_000 };
      const before = JSON.stringify(state),
        input = {
          sequence,
          at: 100_000 + sequence * 5000,
          failed: sequence <= 30,
        };
      const step = advanceFailureBucket("title", state, input, baseline);
      expect(JSON.stringify(state)).toBe(before);
      state = step.state;
      if (step.bucket) {
        completed++;
        expect(step.bucket).toMatchObject({
          started_at: 105_000,
          ended_at: 600_000,
          views: 100,
          failures: 30,
          baseline: { views: 1000, failures: 10 },
          assessment: { state: "alert" },
        });
      }
    }
    expect(completed).toBe(1);
    expect(state).toMatchObject({
      views: 0,
      failures: 0,
      baseline: null,
      lastMemberSequence: 100,
    });
  });
  it("replay and old ledger sequences cannot fill a bucket twice", () => {
    const baseline = { views: 1000, failures: 10 };
    const first = advanceFailureBucket(
      "title",
      initialFailureBucket(),
      { sequence: 10, at: 5000, failed: false },
      baseline,
    );
    for (const sequence of [9, 10]) {
      const step = advanceFailureBucket(
        "title",
        first.state,
        { sequence, at: 6000, failed: true },
        baseline,
      );
      expect(step.state).toEqual(first.state);
      expect(step.bucket).toBeNull();
    }
  });
  it("validates member identity, time and boolean classification", () => {
    for (const member of [
      { sequence: 0, at: 1000, failed: false },
      { sequence: 1, at: NaN, failed: false },
      { sequence: 1, at: 1000, failed: null },
    ])
      expect(() =>
        advanceFailureBucket("title", initialFailureBucket(), member as never, {
          views: 1000,
          failures: 10,
        }),
      ).toThrow();
  });
});
