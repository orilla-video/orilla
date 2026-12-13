import { it, expect } from "vitest";
import { chromium } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";

it("the pinned shipped SDK sends its actual delta batches into our collector with no external beacons", async () => {
  const app = await buildApp(),
    tenant = randomUUID(),
    key = "sdk-probe-" + randomUUID();
  const sdk = await readFile(new URL(import.meta.resolve("mux-embed")));
  expect(createHash("sha256").update(sdk).digest("hex")).toBe(
    "c3a4394417e46ef6d5d68f380f652588b7a0d4b49aea3284820135426f167e6d",
  );
  const external: string[] = [],
    responses: number[] = [];
  app.get("/__data-probe/sdk.mjs", async (_req, reply) =>
    reply.type("application/javascript").send(sdk),
  );
  app.get("/__data-probe", async (_req, reply) =>
    reply
      .type("text/html")
      .send("<!doctype html><title>Local analytics test</title>"),
  );
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data shipped SDK fixture')",
      [tenant],
    );
    await pool.query(
      "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'SDK')",
      [randomUUID(), tenant, key],
    );
    const origin = new URL(await app.listen({ port: 0, host: "127.0.0.1" }));
    origin.hostname = "localhost";
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin.origin) return route.continue();
      external.push(url.origin);
      return route.abort();
    });
    page.on("response", (response) => {
      if (
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/"
      )
        responses.push(response.status());
    });
    await page.goto(origin.origin + "/__data-probe");
    // A literal browser module avoids bundler-injected Node helpers inside page.evaluate callbacks.
    await page.addScriptTag({
      type: "module",
      content: `
      import mux from '/__data-probe/sdk.mjs';
      let position = 0, paused = true;
      const id = 'owned-collector-proof';
      mux.init(id, {
        beaconCollectionDomain: ${JSON.stringify(origin.host)}, disableCookies: true, respectDoNotTrack: true,
        data: { env_key: ${JSON.stringify(key)}, video_id: 'external-fixture', viewer_user_id: 'raw-sdk-fixture-identity', page_url: 'http://localhost/clean-page' },
        getPlayheadTime: () => position,
        getStateData: () => ({ player_is_paused: paused, player_width: 640, player_height: 360, video_source_width: 640, video_source_height: 360, video_source_duration: 20000, video_source_url: 'http://localhost/fixture?token=must-not-persist' })
      });
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      mux.emit(id, 'playerready'); paused = false; mux.emit(id, 'play');
      await wait(50); mux.emit(id, 'playing');
      for(let i=0;i<4;i++){ await wait(100); position+=100; mux.emit(id, 'timeupdate'); }
      paused = true; mux.emit(id, 'pause'); await wait(100);
      mux.emit(id, 'seeking'); position = 10000; mux.emit(id, 'seeked');
      paused = false; mux.emit(id, 'play'); mux.emit(id, 'playing');
      for(let i=0;i<3;i++){ await wait(100); position+=100; mux.emit(id, 'timeupdate'); }
      mux.emit(id, 'error', { player_error_code: 42, player_error_message: 'Controlled fatal error', player_error_severity: 'fatal' });
      mux.emit(id, 'destroy'); await wait(250); window.probeDone = true;
    `,
    });
    await page.waitForFunction("window.probeDone === true");
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT event_count FROM data_views WHERE tenant_id=$1",
              [tenant],
            )
          ).rows[0]?.event_count,
      )
      .toBe(14);
    const row = (
      await pool.query("SELECT * FROM data_views WHERE tenant_id=$1", [tenant])
    ).rows[0];
    expect(row.projection).toMatchObject({
      attempted: true,
      firstFrame: true,
      state: "ended",
      seekCount: 1,
      playbackFailure: true,
      sequence: { complete: true, received: 14 },
    });
    expect(row.projection.playingTimeMs).toBeGreaterThanOrEqual(600);
    expect(row.projection.playingTimeMs).toBeLessThan(2000);
    expect(row.projection.errors).toHaveLength(1);
    expect(row.projection.errors[0].code).toBe("42");
    expect(row.projection.quality.weightedBitrateBps).toBeNull();
    const events = (
      await pool.query(
        "SELECT payload FROM data_events WHERE view_id=$1 ORDER BY sequence",
        [row.id],
      )
    ).rows.map((r) => r.payload);
    expect(events[13]).not.toHaveProperty("player_error_code");
    expect(events[12].player_error_code).toBe(42);
    expect(JSON.stringify({ projection: row.projection, events })).not.toMatch(
      /raw-sdk-fixture-identity|must-not-persist|token=|fixture\?/,
    );
    expect(external).toEqual([]);
    expect(responses.length).toBeGreaterThanOrEqual(2);
    expect(responses.every((status) => status === 204)).toBe(true);
    expect(await context.cookies()).toEqual([]);
    await context.close();
  } finally {
    await browser?.close();
    await app.close();
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await pool.end();
  }
}, 30_000);
