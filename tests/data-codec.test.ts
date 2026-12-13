import { describe, expect, it } from "vitest";
import fixture from "./fixtures/mux-data-5.18.2.json";
import { decodeMuxPacket } from "../packages/data/src/mux-codec.js";

const event = {
  env_key: "publishable-local",
  view_id: "view-one",
  view_sequence_number: 1,
  viewer_time: 1_000,
  event: "play",
};
const packet = (events: unknown[] = [event]) => ({
  metadata: { transmission_timestamp: 1_100 },
  events,
});

describe("Data shipped SDK protocol", () => {
  it("retains actual subview fields and compact aliases without retaining mode payload JSON", () => {
    const decoded = decodeMuxPacket(
      packet([
        {
          ...event,
          vsofp: 29.97,
          vsocc: "avc1.4d401f",
          vsorfnm: "720p",
          ppbmp: "fullscreen",
          ppbmpda: '{"private":"discard"}',
        },
      ]),
    ).events[0];
    expect(decoded).toMatchObject({
      video_source_fps: 29.97,
      video_source_codec: "avc1.4d401f",
      video_source_rendition_name: "720p",
      player_playback_mode: "fullscreen",
    });
    expect(decoded).not.toHaveProperty("player_playback_mode_data");
    for (const value of [null, -1])
      expect(
        decodeMuxPacket(packet([{ ...event, vsofp: value }])).events[0],
      ).toHaveProperty("video_source_fps", null);
    expect(
      decodeMuxPacket(
        packet([{ ...event, vsofp: 29.97, video_source_fps: 29.97 }]),
      ).events[0].video_source_fps,
    ).toBe(29.97);
  });
  it("rejects invalid subview scalars or conflicting aliases rather than losing a boundary", () => {
    for (const fields of [
      { vsofp: 1000.01 },
      { vsofp: NaN },
      { vsofp: "30" },
      { vsofp: 24, video_source_fps: 30 },
      { vsocc: 4 },
      { ppbmp: [] },
    ])
      expect(() =>
        decodeMuxPacket(packet([{ ...event, ...fields }])),
      ).toThrow();
  });

  it("preserves the shipped SDK cumulative ranges without descriptive-text truncation", () => {
    const last = fixture.packets
      .flatMap((p) => decodeMuxPacket(p).events)
      .at(-1)!;
    expect(last).toHaveProperty(
      "video_playback_range",
      '["0:600","10000:10500"]',
    );
    const ranges = JSON.stringify(Array(200).fill("0:1000"));
    expect(
      decodeMuxPacket(packet([{ ...event, video_playback_range: ranges }]))
        .events[0],
    ).toHaveProperty("video_playback_range", ranges);
  });
  it("decodes own content identity aliases and normalizes equivalent range snapshots", () => {
    const compact = decodeMuxPacket(
      packet([
        {
          ...event,
          vasid: "asset-fixture",
          vpbid: "playback-fixture",
          vpbrg: '["0.1:600.8","2:2"]',
        },
      ]),
    ).events[0];
    expect(compact).toMatchObject({
      video_asset_id: "asset-fixture",
      video_playback_id: "playback-fixture",
      video_playback_range: '["0:601"]',
    });
    expect(
      decodeMuxPacket(packet([{ ...event, video_playback_range: null }]))
        .events[0],
    ).toHaveProperty("video_playback_range", null);
    expect(() =>
      decodeMuxPacket(
        packet([{ ...event, vpbrg: "[]", video_playback_range: '["0:1"]' }]),
      ),
    ).toThrow();
    expect(() =>
      decodeMuxPacket(
        packet([{ ...event, video_playback_range: '["0:Infinity"]' }]),
      ),
    ).toThrow();
    expect(() =>
      decodeMuxPacket(
        packet([
          {
            ...event,
            video_asset_id: "https://private.example/asset?token=secret",
          },
        ]),
      ),
    ).toThrow();
  });
  it("decodes the actual three compact batches without losing transient errors", () => {
    const packets = fixture.packets.map(decodeMuxPacket);
    expect(packets.map((p) => p.collectionKey)).toEqual([
      "local-research-key",
      "local-research-key",
      "local-research-key",
    ]);
    const events = packets.flatMap((p) => p.events);
    expect(events).toHaveLength(14);
    expect(events.map((e) => e.view_sequence_number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(events[12]).toMatchObject({
      event: "error",
      player_error_code: 42,
      player_error_severity: "fatal",
      player_error_message: "Synthetic fatal error",
    });
    expect(events[13]).toMatchObject({
      event: "viewend",
      view_playing_time_ms_cumulative: 1103,
      view_watch_time: 1256,
      view_time_to_first_frame: 152,
      view_seek_count: 1,
    });
    expect(events[13]).not.toHaveProperty("player_error_code");
    expect(JSON.stringify(events)).not.toMatch(
      /synthetic_token|https?:|env_key|synthetic\.m3u8/,
    );
  });

  it("normalizes equivalent long and compact names identically and ignores unselected context", () => {
    const compact = {
      ake: "publishable-local",
      xid: "view-one",
      xsqno: 1,
      uti: 1_000,
      e: "play",
      vid: "external-video",
      xpntimscv: 0,
    };
    const long = {
      ...event,
      video_id: "external-video",
      view_playing_time_ms_cumulative: 0,
      page_url: "https://example.test/?token=private",
      viewer_ip: "127.0.0.1",
      viewer_user_agent: "raw",
      unknown: { secret: true },
    };
    expect(decodeMuxPacket(packet([long]))).toEqual(
      decodeMuxPacket(packet([compact])),
    );
    expect(
      decodeMuxPacket(packet([{ ...compact, ...event }])).events[0].event,
    ).toBe("play");
  });

  it.each([
    { ...event, e: "pause" },
    { ...event, xsqno: 2 },
    { ...event, ake: "another-key" },
    { ...event, view_sequence_number: "1" },
    { ...event, viewer_time: NaN },
    { ...event, view_sequence_number: 0 },
    { ...event, view_sequence_number: 10_001 },
    { ...event, view_sequence_number: 1.5 },
    { ...event, event: {} },
    { ...event, player_is_paused: "false" },
    { ...event, video_id: "x".repeat(129) },
    { ...event, view_watch_time: -2 },
    { ...event, view_watch_time: 86_400_001 },
    { ...event, player_error_business_exception: "false" },
  ])("rejects conflicting aliases and invalid selected types: %j", (value) => {
    expect(() => decodeMuxPacket(packet([value]))).toThrow();
  });

  it("bounds batches and payload bytes, requires identity and a single collection key", () => {
    for (const value of [
      null,
      [],
      {},
      { events: [] },
      packet([]),
      packet([{}]),
      packet([event, { ...event, env_key: "another-env" }]),
      packet(Array.from({ length: 301 }, () => event)),
      packet([{ ...event, ignored: "x".repeat(512_000) }]),
      { ...packet(), metadata: { transmission_timestamp: "1100" } },
    ]) {
      expect(() => decodeMuxPacket(value)).toThrow();
    }
    expect(
      decodeMuxPacket(
        packet(
          Array.from({ length: 300 }, (_, i) => ({
            ...event,
            view_sequence_number: i + 1,
          })),
        ),
      ).events,
    ).toHaveLength(300);
  });

  it("rejects prototype fields and non-JSON objects instead of accepting inherited identity", () => {
    const poisoned = JSON.parse('{"__proto__":{"env_key":"other"}}');
    expect(() =>
      decodeMuxPacket(packet([{ ...event, ...poisoned }])),
    ).toThrow();
    expect(() => decodeMuxPacket(packet([Object.create(event)]))).toThrow();
    expect(() => decodeMuxPacket({ ...packet(), constructor: {} })).toThrow();
  });

  it("keeps unknown measurements unavailable, bounds text and removes credential-bearing error URLs", () => {
    const out = decodeMuxPacket(
      packet([
        {
          ...event,
          view_watch_time: -1,
          video_source_bitrate: null,
          video_title: "ñ".repeat(600),
          player_error_message:
            "GET https://media.test/path?token=private failed\nretry",
        },
      ]),
    ).events[0];
    expect(out.view_watch_time).toBeNull();
    expect(out.video_source_bitrate).toBeNull();
    expect(out.video_title).toHaveLength(512);
    expect(out.player_error_message).not.toMatch(/token|private|\n/);
    expect(out.player_error_message).toContain("[url]");
  });
});
