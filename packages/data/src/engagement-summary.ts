import type { EngagementProjection } from "./engagement.js";
import { DATA_LIMITS, DataInputError } from "./types.js";

function bucketCount(durationMs: number) {
  if (
    !Number.isSafeInteger(durationMs) ||
    durationMs < 10 ||
    durationMs > DATA_LIMITS.counterMs
  )
    throw new DataInputError("Invalid engagement duration.");
  return Math.max(10, Math.min(1000, Math.ceil(durationMs / 1000)));
}

/** Stream views into fixed-size arrays; a range touches only two edges. */
export class EngagementAccumulator {
  readonly #count: number;
  readonly #boundaries: number[];
  readonly #density: number[];
  readonly #densityDiff: number[];
  readonly #reach: number[];
  readonly #reachDiff: number[];
  #views = 0;
  constructor(readonly durationMs: number) {
    this.#count = bucketCount(durationMs);
    this.#boundaries = Array.from({ length: this.#count + 1 }, (_, i) =>
      Math.floor((i * durationMs) / this.#count),
    );
    this.#density = Array(this.#count).fill(0);
    this.#densityDiff = Array(this.#count + 1).fill(0);
    this.#reach = Array(this.#count).fill(0);
    this.#reachDiff = Array(this.#count + 1).fill(0);
  }
  add(view: EngagementProjection): boolean {
    if (view.status !== "ready") return false;
    if (
      view.durationMs === null ||
      view.ranges === null ||
      Math.abs(view.durationMs - this.durationMs) >
        Math.max(250, Math.max(view.durationMs, this.durationMs) * 0.01)
    )
      throw new DataInputError("Conflicting engagement durations.");
    for (const [start, end] of view.ranges)
      this.#addRange(
        this.#density,
        this.#densityDiff,
        start,
        Math.min(end, this.durationMs),
      );
    const union: Array<[number, number]> = [];
    for (const [start, end] of [...view.ranges].sort(
      (a, b) => a[0] - b[0] || a[1] - b[1],
    )) {
      const last = union.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else union.push([start, end]);
    }
    for (const [start, end] of union)
      this.#addRange(
        this.#reach,
        this.#reachDiff,
        start,
        Math.min(end, this.durationMs),
      );
    this.#views++;
    return true;
  }
  #addRange(edges: number[], diff: number[], start: number, end: number) {
    if (start >= end) return;
    // Boundaries use floor(i*d/N). A plain floor(start*N/d) misplaces a
    // start exactly on an unequal bucket boundary, hence this upper bound.
    const first = Math.min(
        this.#count - 1,
        Math.ceil(((start + 1) * this.#count) / this.durationMs) - 1,
      ),
      last = Math.min(
        this.#count - 1,
        Math.ceil((end * this.#count) / this.durationMs) - 1,
      );
    if (first === last) {
      edges[first] +=
        (end - start) / (this.#boundaries[first + 1] - this.#boundaries[first]);
      return;
    }
    edges[first] +=
      (this.#boundaries[first + 1] - start) /
      (this.#boundaries[first + 1] - this.#boundaries[first]);
    edges[last] +=
      (end - this.#boundaries[last]) /
      (this.#boundaries[last + 1] - this.#boundaries[last]);
    diff[first + 1]++;
    diff[last]--;
  }
  summary(): { heatmap: number[]; retention: number[]; eligibleViews: number } {
    if (!this.#views) return { heatmap: [], retention: [], eligibleViews: 0 };
    let density = 0,
      reach = 0;
    const heatmap: number[] = [],
      retention: number[] = [];
    for (let i = 0; i < this.#count; i++) {
      density += this.#densityDiff[i];
      reach += this.#reachDiff[i];
      heatmap.push((density + this.#density[i]) / this.#views);
      retention.push(
        Math.min(1, Math.max(0, (reach + this.#reach[i]) / this.#views)),
      );
    }
    return { heatmap, retention, eligibleViews: this.#views };
  }
}

export interface EngagementHotspot {
  start_ms: number;
  end_ms: number;
  score: number;
}

/** Owned local-extrema policy, with separate peaks and valleys. */
export function engagementHotspots(
  heatmap: readonly number[],
  durationMs: number,
  eligibleViews: number,
  direction: "asc" | "desc",
): EngagementHotspot[] {
  const count = bucketCount(durationMs);
  if (eligibleViews < 5 || !heatmap.length) return [];
  if (
    heatmap.length !== count ||
    heatmap.some((v) => !Number.isFinite(v) || v < 0)
  )
    throw new DataInputError("Invalid engagement curve.");
  const min = Math.min(...heatmap),
    max = Math.max(...heatmap),
    span = max - min;
  if (!span) return [];
  const result: EngagementHotspot[] = [];
  for (let start = 0; start < count; ) {
    let end = start + 1;
    while (end < count && heatmap[end] === heatmap[start]) end++;
    const value = heatmap[start],
      neighbors: number[] = [];
    if (start > 0) neighbors.push(heatmap[start - 1]);
    if (end < count) neighbors.push(heatmap[end]);
    if (
      neighbors.length &&
      neighbors.every(
        (n) =>
          (direction === "desc" ? value > n : value < n) &&
          Math.abs(value - n) / span + 1e-12 >= 0.1,
      )
    )
      result.push({
        start_ms: Math.floor((start * durationMs) / count),
        end_ms: Math.floor((end * durationMs) / count),
        score: Math.max(0, Math.min(1, (value - min) / span)),
      });
    start = end;
  }
  return result.sort(
    (a, b) =>
      (direction === "desc" ? b.score - a.score : a.score - b.score) ||
      a.start_ms - b.start_ms,
  );
}
