import { test, expect, type Page } from "@playwright/test";
import { Pool } from "pg";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { TOTP } from "otpauth";
const database = "mfa_browser_" + randomUUID().replaceAll("-", ""),
  previous = { ...process.env };
let pool: Pool,
  admin: Pool,
  app: Awaited<ReturnType<typeof import("../../apps/api/src/app.js").buildApp>>,
  created = false;
const org = randomUUID(),
  env = randomUUID(),
  inviter = randomUUID();
let user: string, email: string;
const password = "Browser MFA password 123!";
const otp = (secret: string, delta = 0) =>
  new TOTP({ secret, algorithm: "SHA1", digits: 6, period: 30 }).generate({
    timestamp: (Math.floor(Date.now() / 30_000) + delta) * 30_000,
  });
test.setTimeout(30_000);
test.beforeAll(async () => {
  process.env.MFA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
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
  const hash = await (
    await import("../../packages/core/identity/passwords.js")
  ).hashPassword(password);
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
    [inviter, "inviter@mfa-browser.example.test", "MFA inviter", hash],
  );
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'MFA browser')",
    [org],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",
    [org, inviter],
  );
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,'MFA browser')", [
    env,
  ]);
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Principal')",
    [env, org],
  );
  app = await (await import("../../apps/api/src/app.js")).buildApp();
  await app.listen({ host: "127.0.0.1", port: 4321 });
});
test.beforeEach(async ({ page }) => {
  page.setDefaultTimeout(7000);
  await pool.query("DELETE FROM login_attempts");
  user = randomUUID();
  email = user + "@mfa-browser.example.test";
  const hash = await (
    await import("../../packages/core/identity/passwords.js")
  ).hashPassword(password);
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
    [user, email, "MFA operator", hash],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
    [org, user],
  );
});
test.afterAll(async () => {
  try {
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    for (const key of Object.keys(process.env))
      if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});
async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email address", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}
const panel = (page: Page) =>
  page.getByRole("region", { name: "Two-step authentication", exact: true });
async function account(page: Page) {
  await page.getByRole("link", { name: "My account", exact: true }).click();
  await expect(panel(page)).toBeVisible();
}
async function setup(page: Page, captureSetup = false) {
  await panel(page)
    .getByRole("button", {
      name: "Enable two-step authentication",
      exact: true,
    })
    .click();
  await panel(page)
    .getByLabel("Current password", { exact: true })
    .fill(password);
  await panel(page)
    .getByRole("button", { name: "Create setup", exact: true })
    .click();
  await expect(
    panel(page).getByRole("img", {
      name: "QR code for your authenticator app",
    }),
  ).toBeVisible();
  const secret = await panel(page)
    .getByLabel("Setup key", { exact: true })
    .inputValue();
  expect(
    await panel(page)
      .getByRole("img")
      .evaluate(
        (image: HTMLImageElement) => image.complete && image.naturalWidth > 0,
      ),
  ).toBe(true);
  if (captureSetup) await capture(page, "setup");
  await panel(page).getByLabel("App code", { exact: true }).fill(otp(secret));
  await panel(page)
    .getByRole("button", { name: "Confirm activation", exact: true })
    .click();
  await expect(
    panel(page).getByRole("textbox", {
      name: "Recovery codes",
      exact: true,
    }),
  ).toBeVisible();
  const codes = (
    await panel(page)
      .getByRole("textbox", { name: "Recovery codes", exact: true })
      .inputValue()
  ).split("\n");
  expect(codes).toHaveLength(10);
  await expect(
    panel(page).getByRole("button", { name: "Close codes", exact: true }),
  ).toBeDisabled();
  await panel(page).getByLabel("I saved my codes").check();
  await panel(page)
    .getByRole("button", { name: "Close codes", exact: true })
    .click();
  return { secret, codes };
}
async function capture(page: Page, state: string) {
  if (process.env.CAPTURE_MFA !== "1") return;
  for (const [size, width] of [
    ["desktop", 1440],
    ["mobile", 390],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      scrollTo(0, 0);
    });
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    const path = `apps/web/.impeccable/review/mfa-${state}-${size}`;
    await page.screenshot({
      path: path + ".png",
      fullPage: true,
      animations: "disabled",
    });
    await writeFile(
      path + ".json",
      JSON.stringify(
        await page.evaluate(() => ({
          viewportWidth: innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          scrollY,
          font: getComputedStyle(document.body).fontFamily,
        })),
        null,
        2,
      ) + "\n",
    );
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}
// Catches incomplete setup/QR, password-only login and reuse of a recovery factor.
test("enrolls via QR, requires MFA on login and recovers with a one-use code", async ({
  page,
}) => {
  await login(page);
  await account(page);
  const e = await setup(page, true);
  await expect(panel(page)).toContainText("Enabled");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await login(page);
  await expect(
    page.getByRole("heading", { name: "Verify your sign-in", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Password", { exact: true })).toHaveCount(0);
  await capture(page, "challenge");
  await page
    .getByLabel("Authentication or recovery code", { exact: true })
    .fill(otp(e.secret, 1));
  await page
    .getByRole("button", { name: "Verify and sign in", exact: true })
    .click();
  await expect(
    page.getByRole("link", { name: "My account", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await login(page);
  await page
    .getByLabel("Authentication or recovery code", { exact: true })
    .fill(e.codes[0]);
  await page
    .getByRole("button", { name: "Verify and sign in", exact: true })
    .click();
  await account(page);
  await expect(panel(page)).toContainText("9 recovery codes");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await login(page);
  await page
    .getByLabel("Authentication or recovery code", { exact: true })
    .fill(e.codes[0]);
  await page
    .getByRole("button", { name: "Verify and sign in", exact: true })
    .click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Verify your sign-in" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Back to password", exact: true })
    .click();
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
});
// Catches unprotected factor changes and failure to retain the operator's fresh CSRF session.
test("rotates codes, confirms disable and keeps account actions usable with refreshed CSRF", async ({
  page,
}) => {
  await login(page);
  await account(page);
  const e = await setup(page);
  await panel(page)
    .getByRole("button", { name: "Generate new codes", exact: true })
    .click();
  await panel(page)
    .getByLabel("Current password", { exact: true })
    .fill(password);
  await panel(page)
    .getByLabel("Authentication or recovery code", { exact: true })
    .fill(e.codes[0]);
  await panel(page)
    .getByRole("button", { name: "Replace codes", exact: true })
    .click();
  const codes = (
    await panel(page)
      .getByRole("textbox", { name: "Recovery codes", exact: true })
      .inputValue()
  ).split("\n");
  expect(codes).not.toContain(e.codes[1]);
  await panel(page).getByLabel("I saved my codes").check();
  await panel(page).getByRole("button", { name: "Close codes" }).click();
  await panel(page)
    .getByRole("button", { name: "Disable", exact: true })
    .click();
  await expect(panel(page)).toContainText("You will no longer need");
  await panel(page)
    .getByLabel("Current password", { exact: true })
    .fill(password);
  await panel(page)
    .getByLabel("Authentication or recovery code", { exact: true })
    .fill(codes[0]);
  await panel(page)
    .getByRole("button", { name: "Confirm deactivation", exact: true })
    .click();
  await expect(panel(page)).toContainText("Disabled");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await login(page);
  await expect(
    page.getByRole("link", { name: "My account", exact: true }),
  ).toBeVisible();
});
// Catches invitation login treating a challenge as an authenticated session.
test("completes an existing-user invitation through the same MFA challenge", async ({
  page,
}) => {
  await login(page);
  await account(page);
  const e = await setup(page);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  const token = randomBytes(32).toString("base64url");
  await pool.query(
    "DELETE FROM memberships WHERE organization_id=$1 AND user_id=$2",
    [org, user],
  );
  await pool.query(
    "INSERT INTO invitations(id,organization_id,email,role,token_hash,expires_at,created_by) VALUES($1,$2,$3,'viewer',$4,now()+interval '1 hour',$5)",
    [
      randomUUID(),
      org,
      email,
      createHash("sha256").update(token).digest("hex"),
      inviter,
    ],
  );
  await page.goto("/invite#" + token);
  await page.getByLabel("Your password", { exact: true }).fill(password);
  await page
    .getByRole("button", { name: "Accept invitation", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Verify your sign-in", exact: true }),
  ).toBeVisible();
  await page
    .getByLabel("Authentication or recovery code", { exact: true })
    .fill(e.codes[0]);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect(
    page.getByRole("link", { name: "My account", exact: true }),
  ).toBeVisible();
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM memberships WHERE organization_id=$1 AND user_id=$2",
        [org, user],
      )
    ).rows[0].n,
  ).toBe(1);
});
// Catches silent setup failure, stale secrets after cancellation and false failure after a lost activation ACK.
test("preserves reauthentication errors, cancels setup and recovers a lost activation ACK", async ({
  page,
}) => {
  await login(page);
  await account(page);
  await panel(page)
    .getByRole("button", {
      name: "Enable two-step authentication",
      exact: true,
    })
    .click();
  await panel(page)
    .getByLabel("Current password", { exact: true })
    .fill("Wrong password 123!");
  await panel(page)
    .getByRole("button", { name: "Create setup", exact: true })
    .click();
  await expect(panel(page).getByRole("alert")).toContainText("Incorrect");
  await panel(page)
    .getByLabel("Current password", { exact: true })
    .fill(password);
  await panel(page)
    .getByRole("button", { name: "Create setup", exact: true })
    .click();
  await panel(page)
    .getByRole("button", { name: "Cancel setup", exact: true })
    .click();
  await expect(
    panel(page).getByLabel("Setup key", { exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(
      async () =>
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM dashboard_mfa_enrollments WHERE user_id=$1",
            [user],
          )
        ).rows[0].n,
    )
    .toBe(0);
  await panel(page)
    .getByRole("button", {
      name: "Enable two-step authentication",
      exact: true,
    })
    .click();
  await panel(page)
    .getByLabel("Current password", { exact: true })
    .fill(password);
  await panel(page)
    .getByRole("button", { name: "Create setup", exact: true })
    .click();
  const secret = await panel(page)
    .getByLabel("Setup key", { exact: true })
    .inputValue();
  await page.route(
    "**/dashboard/mfa/enrollment/confirm",
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await panel(page).getByLabel("App code", { exact: true }).fill(otp(secret));
  await panel(page)
    .getByRole("button", { name: "Confirm activation", exact: true })
    .click();
  // A successful server activation revokes the old session; recovering either refreshes the rotated cookie or requires a fresh MFA login.
  if (
    await page
      .getByRole("link", { name: "My account", exact: true })
      .isVisible()
  ) {
    await panel(page)
      .getByRole("button", { name: "Refresh status", exact: true })
      .click();
  }
  if (await page.getByLabel("Email address", { exact: true }).isVisible()) {
    await login(page);
    await page
      .getByLabel("Authentication or recovery code", { exact: true })
      .fill(otp(secret, 1));
    await page
      .getByRole("button", { name: "Verify and sign in", exact: true })
      .click();
    await account(page);
  }
  await expect(panel(page)).toContainText("Enabled");
  await expect(
    panel(page).getByRole("textbox", {
      name: "Recovery codes",
      exact: true,
    }),
  ).toHaveCount(0);
});
