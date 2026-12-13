import { test, expect, type Page } from "@playwright/test";
import { Pool } from "pg";
import { SMTPServer } from "smtp-server";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";

const database = "recovery_browser_" + randomUUID().replaceAll("-", ""),
  previous = { ...process.env };
let pool: Pool,
  admin: Pool,
  smtp: SMTPServer,
  app: Awaited<ReturnType<typeof import("../../apps/api/src/app.js").buildApp>>,
  mailer: { stop(): Promise<void> },
  created = false;
let smtpFail = false;
const mail: { to: string[]; body: string }[] = [];
const password = "Original browser password 123!",
  newPassword = "Replacement browser password 456!";
let email: string;
test.setTimeout(30_000);
test.beforeAll(async () => {
  smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ["AUTH", "STARTTLS"],
    logger: false,
    onData(stream, session, done) {
      let body = "";
      stream.on("data", (chunk) => (body += chunk.toString()));
      stream.on("end", () => {
        if (smtpFail) {
          done(
            Object.assign(new Error("Temporary SMTP rejection"), {
              responseCode: 451,
            }),
          );
          return;
        }
        mail.push({ to: session.envelope.rcptTo.map((r) => r.address), body });
        done();
      });
    },
  });
  await new Promise<void>((resolve) => smtp.listen(0, "127.0.0.1", resolve));
  Object.assign(process.env, {
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: String((smtp.server.address() as AddressInfo).port),
    SMTP_FROM: "no-reply@recovery-browser.example.test",
    SMTP_TLS_MODE: "local",
    SMTP_USER: "",
    SMTP_PASSWORD: "",
  });
  const local = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  admin = new Pool({
    connectionString: previous.DATABASE_URL ?? local.DATABASE_URL,
    max: 1,
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(previous.DATABASE_URL ?? local.DATABASE_URL);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app = await (await import("../../apps/api/src/app.js")).buildApp();
  await app.listen({ host: "127.0.0.1", port: 4321 });
  mailer = (
    await import(
      "../../apps/api/src/modules/identity/password-recovery-mailer.js"
    )
  ).startPasswordRecoveryMailer();
});
test.beforeEach(async ({ page }) => {
  page.setDefaultTimeout(7000);
  smtpFail = false;
  mail.length = 0;
  await pool.query("DELETE FROM login_attempts");
  email = randomUUID() + "@recovery-browser.example.test";
  const hash = await (
    await import("../../packages/core/identity/passwords.js")
  ).hashPassword(password);
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
    [randomUUID(), email, "Recovery browser", hash],
  );
});
test.afterAll(async () => {
  try {
    await mailer?.stop();
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    if (smtp) await new Promise<void>((resolve) => smtp.close(resolve));
    for (const key of Object.keys(process.env))
      if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});
async function requestLink(page: Page) {
  await page.goto("/");
  await page.getByRole("link", { name: "Forgot your password?" }).click();
  await page.getByLabel("Email address", { exact: true }).fill(email);
  await page.getByRole("button", { name: "Send link" }).click();
  await expect(page.getByRole("status")).toContainText("If an account exists");
  await expect
    .poll(() => mail.filter((m) => m.to.includes(email)).length, {
      timeout: 10_000,
    })
    .toBe(1);
  return link();
}
function link() {
  const body = mail
    .find((m) => m.to.includes(email))!
    .body.replace(/=\r?\n/g, "")
    .replace(/=3D/g, "=");
  const result = body.match(
    /http:\/\/127\.0\.0\.1:5178\/reset-password#[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}/,
  );
  expect(result).not.toBeNull();
  return result![0];
}
async function capture(page: Page, name: string) {
  if (process.env.CAPTURE_RECOVERY !== "1") return;
  for (const [size, width] of [
    ["desktop", 1440],
    ["mobile", 390],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
    });
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    const path = "apps/web/.impeccable/review/recovery-" + name + "-" + size;
    await page.screenshot({ path: path + ".png", fullPage: true });
    const info = await page.evaluate(() => ({
      viewportWidth: innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      scrollY,
      font: getComputedStyle(document.body).fontFamily,
    }));
    await writeFile(path + ".json", JSON.stringify(info, null, 2) + "\n");
  }
}
// Catches a missing self-service path or a reset that cannot actually authenticate afterward.
test("requests a real email, strips URL secret, checks passwords and signs in after reset", async ({
  page,
}) => {
  await page.goto("/");
  await expect
    .poll(() =>
      page
        .getByRole("link", { name: "Forgot your password?" })
        .evaluate((element) => element.getBoundingClientRect().height),
    )
    .toBeGreaterThanOrEqual(44);
  await page.getByRole("link", { name: "Forgot your password?" }).click();
  await expect(
    page.getByRole("heading", { name: "Recover your account", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Email address", { exact: true }).fill(email);
  await capture(page, "request");
  await page.getByRole("button", { name: "Send link" }).click();
  await expect(page.getByRole("status")).toContainText("If an account exists");
  await expect
    .poll(() => mail.filter((m) => m.to.includes(email)).length, {
      timeout: 10_000,
    })
    .toBe(1);
  const resetLink = link(),
    secret = resetLink.split("#")[1];
  const urls: string[] = [];
  page.on("request", (request) => urls.push(request.url()));
  await page.goto(resetLink);
  await expect(page).toHaveURL(/\/reset-password$/);
  expect(urls.some((url) => url.includes(secret))).toBe(false);
  expect(
    await page.evaluate(() =>
      JSON.stringify({ ...localStorage, ...sessionStorage }),
    ),
  ).not.toContain(secret);
  await page.getByLabel("New password", { exact: true }).fill(newPassword);
  await page.getByLabel("Confirm password", { exact: true }).fill(newPassword);
  await capture(page, "reset");
  await page
    .getByLabel("Confirm password", { exact: true })
    .fill("Different password 789!");
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByRole("alert")).toContainText("do not match");
  await page.getByLabel("Confirm password", { exact: true }).fill(newPassword);
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByRole("status")).toContainText("Password updated");
  await page.getByRole("link", { name: "Back to sign in" }).click();
  await page.getByLabel("Email address", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(newPassword);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
});
// Catches unusable missing/expired/consumed links and disclosure of nonexistent accounts.
test("offers a new link after expiry or missing token and keeps unknown requests generic", async ({
  page,
}) => {
  const value = await requestLink(page);
  await pool.query(
    "UPDATE dashboard_password_resets SET expires_at=now()-interval '1 second'",
  );
  await page.goto(value);
  await page.getByLabel("New password", { exact: true }).fill(newPassword);
  await page.getByLabel("Confirm password", { exact: true }).fill(newPassword);
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByRole("alert")).toContainText("expired");
  await page.getByRole("link", { name: "Request another link" }).click();
  await page
    .getByLabel("Email address", { exact: true })
    .fill("absent@recovery-browser.example.test");
  await page.getByRole("button", { name: "Send link" }).click();
  await expect(page.getByRole("status")).toContainText("If an account exists");
  await page.goto("/reset-password");
  await expect(
    page.getByRole("link", { name: "Request another link" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Save password" })).toHaveCount(
    0,
  );
});
// Catches input loss and unavailable recovery presenting a working submission action.
test("preserves email on failed request and retries configuration availability", async ({
  page,
}) => {
  await page.goto("/forgot-password");
  await expect(page.getByRole("button", { name: "Send link" })).toBeEnabled();
  await page.getByLabel("Email address", { exact: true }).fill(email);
  await page.route("**/dashboard/password-recovery", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ message: "SMTP temporalmente indisponible" }),
        })
      : route.continue(),
  );
  await page.getByRole("button", { name: "Send link" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "SMTP temporalmente indisponible",
  );
  await expect(page.getByLabel("Email address", { exact: true })).toHaveValue(
    email,
  );
  await page.unroute("**/dashboard/password-recovery");
  await page.getByRole("button", { name: "Send link" }).click();
  await expect(page.getByRole("status")).toContainText("If an account exists");
  const { config } = await import(
      "../../packages/core/infrastructure/config.js"
    ),
    saved = config.smtp;
  config.smtp = null;
  try {
    await page.goto("/forgot-password");
    await expect(page.getByRole("alert")).toContainText("unavailable");
    await expect(
      page.getByRole("button", { name: "Send link" }),
    ).toBeDisabled();
  } finally {
    config.smtp = saved;
  }
  await page.getByRole("button", { name: "Check availability" }).click();
  await expect(page.getByRole("button", { name: "Send link" })).toBeEnabled();
});
// Catches a consumed-link retry appearing successful or starting a session automatically.
test("handles a lost reset ACK through explicit login without reusing the consumed link", async ({
  page,
}) => {
  const value = await requestLink(page);
  await page.goto(value);
  await page.getByLabel("New password", { exact: true }).fill(newPassword);
  await page.getByLabel("Confirm password", { exact: true }).fill(newPassword);
  await page.route(
    "**/dashboard/password-recovery/reset",
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByRole("alert")).toContainText("expired");
  await page.getByRole("link", { name: "Back to sign in" }).click();
  await page.getByLabel("Email address", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(newPassword);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
});
