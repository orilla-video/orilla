import type {
  SubviewSegment,
  SubviewDimension,
} from "../../../../../packages/data/src/subviews.js";
import { apiError } from "../../shared/auth.js";
import {
  matchesSubviewFilters,
  subviewSelector,
  type SubviewQuery,
} from "./subviews-query.js";

export interface SubviewBreakdownRow {
  breakdown_value: string;
  metric_value: number;
  group_by_values: (string | number | null)[] | null;
  orilla: { percentage: number | null; synthetic_other: boolean };
}
type Group = { key: string; tuple: (string | number | null)[]; ms: number };
type ViewDimensions = Record<string, string | null>;
type Bucket = {
  start: number;
  end: number;
  date: string;
  status: "complete" | "partial";
  values: Map<string, number>;
};
const utf8 = (a: string, b: string) =>
  Buffer.compare(Buffer.from(a), Buffer.from(b));
const sorted = (groups: Map<string, Group>) =>
  [...groups.values()].sort((a, b) => b.ms - a.ms || utf8(a.key, b.key));
export const subviewBudget = () =>
  apiError(
    413,
    "subview_limit",
    "Subview query exceeds its bounded processing budget.",
  );
const row = (group: Group, total: number): SubviewBreakdownRow => ({
  breakdown_value: group.key,
  metric_value: group.ms,
  group_by_values: group.tuple,
  orilla: {
    percentage: total ? group.ms / total : null,
    synthetic_other: false,
  },
});
function topRows(
  groups: Map<string, Group>,
  limit: number,
): SubviewBreakdownRow[] {
  const all = sorted(groups),
    total = all.reduce((sum, g) => sum + g.ms, 0),
    rows = all.slice(0, limit).map((g) => row(g, total));
  const remaining = all.slice(limit).reduce((sum, g) => sum + g.ms, 0);
  if (remaining > 0)
    rows.push({
      breakdown_value: "other",
      metric_value: remaining,
      group_by_values: null,
      orilla: { percentage: remaining / total, synthetic_other: true },
    });
  return rows;
}

/** Two passes: bounded global groups first, only global TopN + Other per bucket. */
export class SubviewAccumulator {
  totalMs = 0;
  unknownGroupMs = 0;
  private groups = new Map<string, Group>();
  private comparisons: Map<string, Group>[];
  private dimensionTotals = new Map<
    string,
    { value: string | null; ms: number }
  >();
  private buckets: Bucket[] = [];
  private selectedRows: SubviewBreakdownRow[] = [];
  private selectedKeys = new Set<string>();
  private bucketSize = 3600000;
  private bucketOrigin = 0;
  constructor(
    readonly q: SubviewQuery,
    readonly dimension?: string,
  ) {
    this.comparisons = q.comparisonValues.map(() => new Map());
  }
  private resolve(
    segment: SubviewSegment,
    view: ViewDimensions,
    dimension: string,
  ): string | null {
    const value = Object.hasOwn(view, dimension)
      ? view[dimension]
      : segment.attributes[dimension as SubviewDimension];
    return value === undefined || value === null ? null : String(value);
  }
  private clip(segment: SubviewSegment, view: ViewDimensions) {
    if (
      segment.type !== this.q.type ||
      !matchesSubviewFilters(this.q.viewFilters, (key) =>
        this.resolve(segment, view, key),
      ) ||
      !matchesSubviewFilters(this.q.subviewFilters, (key) =>
        this.resolve(segment, view, key),
      )
    )
      return null;
    const start = Math.max(segment.startedAt, this.q.timeframe[0] * 1000),
      end = Math.min(segment.endedAt, this.q.timeframe[1] * 1000);
    if (end <= start) return null;
    const ms =
      (segment.playingTimeMs * (end - start)) /
      (segment.endedAt - segment.startedAt);
    const tuple = this.q.groupBy.map((key) => segment.attributes[key] ?? null),
      key = JSON.stringify(tuple);
    return { start, end, ms, tuple, key };
  }
  private increment(
    groups: Map<string, Group>,
    key: string,
    tuple: Group["tuple"],
    ms: number,
  ) {
    const group = groups.get(key);
    if (group) {
      group.ms += ms;
      return;
    }
    if (groups.size >= 10000) throw subviewBudget();
    groups.set(key, { key, tuple, ms });
  }
  add(segment: SubviewSegment, view: ViewDimensions = {}) {
    const c = this.clip(segment, view);
    if (!c) return;
    this.increment(this.groups, c.key, c.tuple, c.ms);
    this.totalMs += c.ms;
    if (c.tuple.includes(null)) this.unknownGroupMs += c.ms;
    if (this.q.dimension) {
      const value = this.resolve(segment, view, this.q.dimension);
      this.q.comparisonValues.forEach((v, i) => {
        if (v.value === value)
          this.increment(this.comparisons[i], c.key, c.tuple, c.ms);
      });
    }
    if (this.dimension) {
      const value = this.resolve(segment, view, this.dimension),
        key = JSON.stringify(value),
        entry = this.dimensionTotals.get(key);
      if (entry) entry.ms += c.ms;
      else {
        if (this.dimensionTotals.size >= 10000) throw subviewBudget();
        this.dimensionTotals.set(key, { value, ms: c.ms });
      }
    }
  }
  breakdown() {
    const all = sorted(this.groups);
    return {
      data: all
        .slice(this.q.offset, this.q.offset + this.q.limit)
        .map((g) => row(g, this.totalMs)),
      total_row_count: all.length,
    };
  }
  ranking(limit = this.q.topN) {
    return topRows(this.groups, limit);
  }
  comparison() {
    return this.q.comparisonValues.map((v, i) => ({
      dimension_value: v.selector,
      values: topRows(this.comparisons[i], this.q.topN),
    }));
  }
  dimensionValues() {
    const direction = this.q.direction === "asc" ? 1 : -1;
    const compareValue = (a: string | null, b: string | null) =>
      a === null ? (b === null ? 0 : 1) : b === null ? -1 : utf8(a, b);
    const all = [...this.dimensionTotals.values()]
      .filter((v) => (v.value ?? "").includes(this.q.query))
      .sort((a, b) =>
        this.q.orderBy === "value"
          ? direction * compareValue(a.value, b.value)
          : direction * (a.ms - b.ms) || compareValue(a.value, b.value),
      );
    return {
      data: all.slice(this.q.offset, this.q.offset + this.q.limit).map((v) => ({
        value: subviewSelector(v.value),
        playing_time: v.ms,
        orilla: { display_value: v.value, is_missing: v.value === null },
      })),
      total_row_count: all.length,
    };
  }
  prepareTimeseries(completeThrough: number) {
    this.selectedRows = this.ranking();
    this.buckets = [];
    const size = this.q.granularity === "hour" ? 3600000 : 86400000,
      start = this.q.timeframe[0] * 1000,
      end = this.q.timeframe[1] * 1000,
      watermark = Math.max(start, Math.min(end, completeThrough));
    this.selectedKeys = new Set(
      this.selectedRows.map((r) => r.breakdown_value),
    );
    this.bucketSize = size;
    this.bucketOrigin = Math.floor(start / size) * size;
    for (
      let at = Math.floor(start / size) * size;
      at < end && at < watermark;
      at += size
    ) {
      const until = Math.min(end, at + size);
      this.buckets.push({
        start: Math.max(start, at),
        end: until,
        date: new Date(at).toISOString(),
        status: until <= watermark ? "complete" : "partial",
        values: new Map(this.selectedRows.map((r) => [r.breakdown_value, 0])),
      });
      if (this.buckets.length > 721) throw subviewBudget();
    }
  }
  addToTimeseries(segment: SubviewSegment, view: ViewDimensions = {}) {
    const c = this.clip(segment, view);
    if (!c) return;
    const key = this.selectedKeys.has(c.key) ? c.key : "other";
    const from = Math.max(
        0,
        Math.floor((c.start - this.bucketOrigin) / this.bucketSize),
      ),
      to = Math.min(
        this.buckets.length,
        Math.ceil((c.end - this.bucketOrigin) / this.bucketSize),
      );
    for (let i = from; i < to; i++) {
      const b = this.buckets[i],
        width = Math.min(c.end, b.end) - Math.max(c.start, b.start);
      if (width > 0 && b.values.has(key))
        b.values.set(
          key,
          b.values.get(key)! +
            (segment.playingTimeMs * width) /
              (segment.endedAt - segment.startedAt),
        );
    }
  }
  timeseries() {
    return this.buckets.map((b) => {
      const total = [...b.values.values()].reduce((s, n) => s + n, 0);
      return {
        date: b.date,
        status: b.status,
        values: this.selectedRows.map((r) => {
          const ms = b.values.get(r.breakdown_value)!;
          return {
            ...r,
            metric_value: ms,
            orilla: { ...r.orilla, percentage: total ? ms / total : null },
          };
        }),
      };
    });
  }
}
