import { it, expect } from "vitest";
import { decodeMuxPacket } from "../packages/data/src/mux-codec.js";
import { projectView } from "../packages/data/src/projection.js";
import type { DataRecord, MuxEvent } from "../packages/data/src/types.js";
const packet = (extra: Record<string, unknown>) => ({
  metadata: { transmission_timestamp: 1000 },
  events: [
    {
      env_key: "local",
      view_id: "cdn",
      view_sequence_number: 1,
      viewer_time: 900,
      event: "play",
      ...extra,
    },
  ],
});
const record = (sequence: number, cdn?: string | null): DataRecord => ({
  event: {
    view_id: "cdn",
    event: "play",
    view_sequence_number: sequence,
    viewer_time: sequence * 100,
    ...(cdn !== undefined ? { video_cdn: cdn } : {}),
  } as MuxEvent,
  occurredAt: sequence * 100,
  receivedAt: 2000,
});

it("selects CDN names and shipped aliases without retaining request headers or URLs", () => {
  expect(
    decodeMuxPacket(
      packet({
        vdn: "Fastly Edge",
        request_response_headers: { Authorization: "Bearer secret" },
        request_url: "https://private/?token=secret",
      }),
    ).events[0],
  ).toMatchObject({ video_cdn: "fastly_edge" });
  expect(
    JSON.stringify(
      decodeMuxPacket(
        packet({
          vdn: "fastly",
          request_response_headers: { secret: "private" },
          request_url: "https://private/",
        }),
      ),
    ),
  ).not.toMatch(/private|request_response_headers|request_url/);
  expect(
    decodeMuxPacket(packet({ video_cdn: "x".repeat(128) })).events[0].video_cdn,
  ).toHaveLength(128);
  for (const value of [
    "x".repeat(129),
    "https://private/?token=secret",
    "bad\nvalue",
    [],
    4,
  ])
    expect(() => decodeMuxPacket(packet({ video_cdn: value }))).toThrow();
  expect(() =>
    decodeMuxPacket(packet({ video_cdn: "fastly", vdn: "akamai" })),
  ).toThrow();
});
it("keeps ordered CDN revisits while collapsing adjacent observations and duplicate delivery", () => {
  const records = [
    record(1, "fastly"),
    record(2, "fastly"),
    record(3, "akamai"),
    record(4, "fastly"),
    record(5),
  ];
  expect(projectView(records)).toMatchObject({
    cdnTrace: ["fastly", "akamai", "fastly"],
    cdnTraceComplete: true,
  });
  expect(projectView([...records].reverse())).toEqual(projectView(records));
  expect(projectView([...records, ...structuredClone(records)])).toEqual(
    projectView(records),
  );
});
it("distinguishes missing CDN data and incomplete sequences, and repairs a late transition", () => {
  expect(projectView([record(1)])).toMatchObject({
    cdnTrace: null,
    cdnTraceComplete: false,
  });
  expect(projectView([record(1, "fastly"), record(3, "akamai")])).toMatchObject(
    { cdnTrace: ["fastly", "akamai"], cdnTraceComplete: false },
  );
  expect(
    projectView([
      record(1, "fastly"),
      record(3, "akamai"),
      record(2, "cloudfront"),
    ]),
  ).toMatchObject({
    cdnTrace: ["fastly", "cloudfront", "akamai"],
    cdnTraceComplete: true,
  });
  expect(projectView([record(1, "fastly"), record(2, null)])).toMatchObject({
    cdnTrace: ["fastly"],
    cdnTraceComplete: true,
  });
});
