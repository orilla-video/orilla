import { it, expect } from "vitest";
import { chromium } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
it("captures actual shipped SDK CDN changes from synthetic network responses without storing headers", async () => {
  const app = await buildApp(),
    tenant = randomUUID(),
    key = "cdn-sdk-" + randomUUID();
  const sdk = await readFile(new URL(import.meta.resolve("mux-embed")));
  expect(createHash("sha256").update(sdk).digest("hex")).toBe(
    "c3a4394417e46ef6d5d68f380f652588b7a0d4b49aea3284820135426f167e6d",
  );
  const external: string[] = [];
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  app.get("/__cdn/sdk.mjs", async (_req, reply) =>
    reply.type("application/javascript").send(sdk),
  );
  app.get("/__cdn", async (_req, reply) =>
    reply
      .type("text/html")
      .send("<!doctype html><title>Local CDN SDK test</title>"),
  );
  try {
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'CDN shipped SDK fixture')",
      [tenant],
    );
    await pool.query(
      "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'CDN')",
      [randomUUID(), tenant, key],
    );
    const origin = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
    origin.hostname = "localhost";
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext(),
      page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin.origin) return route.continue();
      external.push(url.origin);
      return route.abort();
    });
    await page.goto(origin.origin + "/__cdn");
    await page.addScriptTag({
      type: "module",
      content: `
   import mux from '/__cdn/sdk.mjs';
   mux.init('cdn',{beaconCollectionDomain:${JSON.stringify(origin.host)},disableCookies:true,data:{env_key:${JSON.stringify(key)},video_id:'cdn-fixture'},getPlayheadTime:()=>0,getStateData:()=>({player_is_paused:false})});
   mux.emit('cdn','playerready');mux.emit('cdn','play');mux.emit('cdn','playing');
   for(const cdn of ['fastly','fastly','akamai','fastly']){
    mux.emit('cdn','requestcompleted',{request_type:'media',request_start:Date.now(),request_response_headers:{'x-cdn':cdn,'authorization':'Bearer must-not-persist'},request_url:'https://synthetic.invalid/?token=must-not-persist'});
    await new Promise(r=>setTimeout(r,5));
   }
   mux.emit('cdn','destroy');window.cdnProbeDone=true;
  `,
    });
    await page.waitForFunction("window.cdnProbeDone===true");
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT projection FROM data_views WHERE tenant_id=$1",
              [tenant],
            )
          ).rows[0]?.projection.cdnTrace,
        { timeout: 5000 },
      )
      .toEqual(["fastly", "akamai", "fastly"]);
    const stored = (
      await pool.query(
        "SELECT projection,payload FROM data_views v JOIN data_events e ON e.view_id=v.id WHERE v.tenant_id=$1",
        [tenant],
      )
    ).rows;
    expect(JSON.stringify(stored)).not.toMatch(
      /must-not-persist|request_response_headers|request_url|synthetic.invalid/,
    );
    expect(external).toEqual([]);
    await context.close();
  } finally {
    await browser?.close();
    await app.close();
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await pool.end();
  }
}, 15000);
