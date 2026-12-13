import { it, expect } from "vitest";
import {
  annotationInput,
  annotationWindow,
  assertAnnotationDate,
  annotationQuery,
} from "../apps/api/src/modules/analytics/annotation-contract.js";

it.each([
  [
    "2026-03-31T12:34:56.789Z",
    "2025-02-28T12:34:56.789Z",
    "2026-04-14T12:34:56.789Z",
  ],
  [
    "2025-03-31T01:02:03.004Z",
    "2024-02-29T01:02:03.004Z",
    "2025-04-14T01:02:03.004Z",
  ],
  [
    "2026-01-31T22:00:00.000Z",
    "2024-12-31T22:00:00.000Z",
    "2026-02-14T22:00:00.000Z",
  ],
])(
  "uses calendar UTC bounds for %s without rolling an invalid day into March",
  (now, start, end) => {
    expect(annotationWindow(Date.parse(now))).toEqual({
      start: Date.parse(start),
      end: Date.parse(end),
    });
  },
);

it("includes exact date bounds and keeps an unchanged old annotation editable", () => {
  const now = Date.parse("2026-03-31T12:34:56.789Z"),
    start = Date.parse("2025-02-28T12:34:56.789Z"),
    end = Date.parse("2026-04-14T12:34:56.789Z");
  expect(() => assertAnnotationDate(start, now)).not.toThrow();
  expect(() => assertAnnotationDate(end, now)).not.toThrow();
  expect(() => assertAnnotationDate(start - 1, now)).toThrow();
  expect(() => assertAnnotationDate(end + 1, now)).toThrow();
  expect(() => assertAnnotationDate(0, now, 0)).not.toThrow();
  expect(() => assertAnnotationDate(1, now, 0)).toThrow();
});

it("normalizes numeric Unix seconds and keeps note content literal including whitespace and Unicode", () => {
  const parsed = annotationInput(
    {
      date: 1700000000.123,
      note: "  Versión 🎥\n<script>alert(1)</script>  ",
      sub_property_id: "",
    },
    "create",
  );
  expect(parsed).toMatchObject({
    dateMs: 1700000000123,
    note: "  Versión 🎥\n<script>alert(1)</script>  ",
    subPropertyId: null,
  });
  expect(
    annotationInput({ date: 1700000000, note: "x" }, "update").subPropertyId,
  ).toBeUndefined();
  expect(
    annotationInput(
      { date: 1700000000, note: "x", sub_property_id: "course:one" },
      "update",
    ).subPropertyId,
  ).toBe("course:one");
});

it("accepts maximum text lengths without truncating and rejects overlong or malformed inputs", () => {
  expect(
    annotationInput(
      {
        date: 1700000000,
        note: "x".repeat(4000),
        sub_property_id: "x".repeat(255),
      },
      "create",
    ).note,
  ).toHaveLength(4000);
  for (const patch of [
    { date: "1700000000" },
    { date: NaN },
    { date: Infinity },
    { date: 1e20 },
    { note: "" },
    { note: " \n " },
    { note: "x".repeat(4001) },
    { note: "bad\u0000text" },
    { sub_property_id: null },
    { sub_property_id: "x".repeat(256) },
    { sub_property_id: "bad\nlabel" },
    { unknown: true },
    { request_id: "invalid" },
    { version: 1 },
  ])
    expect(
      () =>
        annotationInput({ date: 1700000000, note: "x", ...patch }, "create"),
      JSON.stringify(patch),
    ).toThrow();
  for (const patch of [
    { note: undefined },
    { date: undefined },
    { version: 0 },
    { version: 1.5 },
    { request_id: "11111111-1111-4111-8111-111111111111" },
  ])
    expect(() =>
      annotationInput({ date: 1700000000, note: "x", ...patch }, "update"),
    ).toThrow();
});

it("parses a bounded list window once, preserving fractional timestamp units and exclusive end", () => {
  const now = Date.parse("2026-10-15T12:00:00Z");
  expect(
    annotationQuery(
      "/?timeframe[]=24:hours&limit=1&page=2&order_direction=asc",
      now,
    ),
  ).toEqual({
    page: 2,
    limit: 1,
    offset: 1,
    direction: "ASC",
    range: { start: Date.parse("2026-10-14T12:00:00Z"), end: now },
  });
  expect(
    annotationQuery(
      "/?timeframe[]=1700000000.123&timeframe[]=1700000001.123",
      now,
    ).range,
  ).toEqual({ start: 1700000000123, end: 1700000001123 });
  expect(annotationQuery("/", now)).toEqual({
    page: 1,
    limit: 25,
    offset: 0,
    direction: "DESC",
    range: null,
  });
  for (const query of [
    "?page=0",
    "?page=1000001",
    "?limit=101",
    "?limit=2&limit=3",
    "?timeframe[]=401:days",
    "?timeframe[]=0:hours",
    "?timeframe[]=24:hours&timeframe[]=7:days",
    "?timeframe[]=2&timeframe[]=1",
    "?timeframe[]=NaN&timeframe[]=1",
    "?timeframe[]=1&timeframe[]=2&timeframe[]=3",
    "?filters[]=video_id:x",
    "?sub_property_id=x",
    "?order_direction=up",
  ])
    expect(() => annotationQuery("/" + query, now), query).toThrow();
});
