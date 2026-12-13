import { expect, it } from "vitest";
import {
  validAnalyticsConfig,
  analyticsConfigKey,
  defaultAnalyticsConfig,
} from "../packages/data/src/dashboard-presets.js";
import { panelConfig } from "./helpers/analytics-panel-fixture.js";
it("accepts version2 with the existing panels' complete query settings", () => {
  const v = panelConfig();
  v.queries.analysis.comparison.b = "[null]";
  v.queries.subviews.comparison.values = ["__empty__", "\\__empty__"];
  expect(validAnalyticsConfig(v)).toBe(true);
});
it("compares legacy views as default panel queries instead of creating spurious unsaved changes", () => {
  const v = panelConfig();
  const { queries, ...legacy } = v;
  legacy.version = 1;
  expect(analyticsConfigKey(legacy as never)).toBe(
    analyticsConfigKey(v as never),
  );
});
it("treats changes to actual panel queries as unsaved independently of object key order", () => {
  const v = panelConfig(),
    other = panelConfig();
  other.queries.alerts.status = "closed";
  expect(analyticsConfigKey(v as never)).not.toBe(
    analyticsConfigKey(other as never),
  );
  const reordered = {
    ...v,
    queries: Object.fromEntries(Object.entries(v.queries).reverse()),
  };
  expect(analyticsConfigKey(v as never)).toBe(
    analyticsConfigKey(reordered as never),
  );
});
it("compares equivalent literal cohort tokens semantically while preserving literal missing markers", () => {
  const a = panelConfig(),
    b = panelConfig();
  a.queries.analysis.comparison.b = '["__empty__"]';
  b.queries.analysis.comparison.b = ' [ "__empty__" ] ';
  expect(analyticsConfigKey(a as never)).toBe(analyticsConfigKey(b as never));
  b.queries.analysis.comparison.b = "[null]";
  expect(analyticsConfigKey(a as never)).not.toBe(
    analyticsConfigKey(b as never),
  );
});
it("gives independent editable defaults to each analytics workspace", () => {
  const a = defaultAnalyticsConfig(),
    b = defaultAnalyticsConfig();
  expect(a.version).toBe(2);
  if (a.version !== 2 || b.version !== 2)
    throw Error("Expected panel-query defaults");
  a.queries.analysis.comparison.b = '["Chrome"]';
  expect(b.queries.analysis.comparison.b).toBe("");
});
const invalidCases: Array<
  [string, (v: ReturnType<typeof panelConfig>) => void]
> = [
  [
    "unknown query field",
    (v: ReturnType<typeof panelConfig>) =>
      Object.assign(v.queries.alerts, { destination: "private" }),
  ],
  [
    "unsupported metric",
    (v: ReturnType<typeof panelConfig>) =>
      (v.queries.analysis.metric = "invented"),
  ],
  [
    "unsupported measurement pair",
    (v: ReturnType<typeof panelConfig>) => {
      v.queries.analysis.metric = "views";
      v.queries.analysis.measurement = "median";
    },
  ],
  [
    "unsupported dimension",
    (v: ReturnType<typeof panelConfig>) =>
      (v.queries.analysis.comparison.dimension = "secret"),
  ],
  [
    "malformed group",
    (v: ReturnType<typeof panelConfig>) =>
      (v.queries.analysis.comparison.b = "[{},1]"),
  ],
  [
    "oversized group",
    (v: ReturnType<typeof panelConfig>) =>
      (v.queries.analysis.comparison.b = JSON.stringify(["x".repeat(513)])),
  ],
  [
    "subview type dimension mismatch",
    (v: ReturnType<typeof panelConfig>) => {
      v.queries.subviews.type = "playback_mode";
      v.queries.subviews.comparison.dimension = "video_source_codec";
    },
  ],
  [
    "duplicate literal selectors",
    (v: ReturnType<typeof panelConfig>) =>
      (v.queries.subviews.comparison.values = ["", "\\"]),
  ],
  [
    "too many comparison values",
    (v: ReturnType<typeof panelConfig>) =>
      (v.queries.subviews.comparison.values = ["1", "2", "3", "4", "5"]),
  ],
  [
    "oversized search",
    (v: ReturnType<typeof panelConfig>) =>
      (v.queries.subviews.comparison.search = "x".repeat(513)),
  ],
  [
    "unsupported engagement measurement",
    (v: ReturnType<typeof panelConfig>) =>
      (v.queries.engagement.measure = "fake"),
  ],
  [
    "unsupported incident status",
    (v: ReturnType<typeof panelConfig>) =>
      (v.queries.alerts.status = "acknowledged"),
  ],
];
it.each(invalidCases)(
  "rejects %s before a saved query can be restored",
  (_name, change) => {
    const v = panelConfig();
    change(v);
    expect(validAnalyticsConfig(v)).toBe(false);
  },
);
