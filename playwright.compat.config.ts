import { defineConfig } from "@playwright/test";

/** Local engine coverage; WebKit/Linux does not certify Safari or Apple devices. */
export default defineConfig({
  testDir: "tests/e2e",
  testMatch: [
    "player-chapters-keyboard.spec.ts",
    "player-preview-keyboard.spec.ts",
    "player-transport-keyboard.spec.ts",
    "player-renewal-engines.spec.ts",
  ],
  timeout: 30000,
  workers: 1,
  retries: 0,
  outputDir: ".local/player-engine-compat/results",
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:5178",
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
  },
  projects: [
    { name: "firefox", use: { browserName: "firefox" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
});
