// Run against a disposable local installation after building the example.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { Orilla } from "@orilla-video/sdk";

const state = async (file) =>
  JSON.parse(await readFile("../../.local/orilla/" + file + ".json", "utf8"));
const { origin: baseURL } = await state("deployment");
assert.match(baseURL, /^http:\/\/127\.0\.0\.1:\d+$/);
const { tokenId, tokenSecret } = await state("credentials");
const client = new Orilla({ baseURL, tokenId, tokenSecret });
const pass = randomBytes(32).toString("hex");
const socket = createServer();
await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
const port = String(socket.address().port);
await new Promise((resolve) => socket.close(resolve));
const origin = "http://127.0.0.1:" + port;
const root = await mkdtemp(join(tmpdir(), "orilla-next-"));
const app = spawn(
  process.execPath,
  [
    "node_modules/next/dist/bin/next",
    "start",
    "--hostname",
    "127.0.0.1",
    "--port",
    port,
  ],
  {
    env: {
      PATH: process.env.PATH,
      NEXT_TELEMETRY_DISABLED: "1",
      APP_ORIGIN: origin,
      UPLOADER_PASS: pass,
      ORILLA_URL: baseURL,
      ORILLA_TOKEN_ID: tokenId,
      ORILLA_TOKEN_SECRET: tokenSecret,
    },
    stdio: "ignore",
  },
);
let browser, id;
try {
  const file = join(root, "test.mp4");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=480x270:rate=24",
    "-t",
    "5",
    "-c:v",
    "libx264",
    "-threads",
    "2",
    file,
  ]);
  for (let i = 0; i < 60; i++) {
    if (app.exitCode !== null) throw Error("Next server exited");
    if ((await fetch(origin).catch(() => null))?.ok) break;
    await wait(250);
  }
  for (const headers of [
    { origin },
    { origin: "https://invalid.example", authorization: "Bearer " + pass },
  ]) {
    assert.equal(
      (await fetch(origin + "/api/video", { method: "POST", headers })).status,
      403,
    );
  }
  browser = await chromium.launch({
    executablePath: chromium.executablePath(),
  });
  const offline = await browser.newPage({ javaScriptEnabled: false });
  await offline.goto(origin);
  assert.equal(await offline.locator("form").getAttribute("method"), "post");
  assert.equal(
    await offline.locator("form").getAttribute("action"),
    "/api/video",
  );
  await offline.close();
  const page = await browser.newPage();
  await page.goto(origin);
  await page.getByLabel("Uploader password").fill(pass);
  await page.getByLabel("Video file").setInputFiles(file);
  const created = page.waitForResponse(origin + "/api/video");
  await page.getByRole("button", { name: "Upload" }).click();
  const response = await created;
  assert.equal(response.status(), 200);
  const session = await response.json();
  id = session.id;
  assert.deepEqual(Object.keys(session).sort(), ["id", "url"]);
  assert.equal(new URL(session.url).origin, baseURL);
  await page.waitForFunction(
    () => document.querySelector("[role=status]")?.textContent === "Ready",
    null,
    { timeout: 150000 },
  );
  const video = page.locator("video").first();
  await video.evaluate((v) => {
    v.muted = true;
    return v.play();
  });
  await page.waitForFunction(
    () => document.querySelector("video")?.currentTime > 0.5,
  );
  console.log(
    "Next authorization, direct browser upload, processing and HLS playback passed.",
  );
} finally {
  app.kill("SIGTERM");
  await browser?.close();
  await rm(root, { recursive: true, force: true });
  if (id) {
    const uploaded = await client.uploads.retrieve(id);
    if (uploaded.asset_id) await client.assets.delete(uploaded.asset_id);
    else if (uploaded.status === "waiting") await client.uploads.cancel(id);
  }
}
