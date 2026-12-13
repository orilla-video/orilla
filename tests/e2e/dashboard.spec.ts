import { openLibraryAsset } from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";

test("dashboard sessions, environments, tokens, webhooks, invitations and real upload", async ({
  page,
  browser,
  request,
}) => {
  page.setDefaultTimeout(15000);
  await mkdir("apps/web/.impeccable/review", { recursive: true });
  const capture = async (name: string) => {
    for (const [suffix, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.screenshot({
        path: `apps/web/.impeccable/review/${name}-${suffix}.png`,
        fullPage: true,
        animations: "disabled",
      });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const org = randomUUID(),
    env = randomUUID(),
    userId = randomUUID(),
    email = `browser-${randomUUID()}@example.test`,
    password = "Browser session test 123!";
  const invitedEmail = `invited-${randomUUID()}@example.test`;
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
    org,
    "Team de pruebas",
  ]);
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    env,
    "Tests",
  ]);
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
    [env, org, "Desarrollo"],
  );
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
    [userId, email, "Operador de pruebas", await hashPassword(password)],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",
    [org, userId],
  );
  try {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await capture("login");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Video library" }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Video library" }),
    ).toBeVisible();
    expect(await page.evaluate(() => document.cookie)).not.toContain(
      "orilla_session",
    );
    await capture("library");
    await page.route("**/v1/assets", (route) =>
      route.fulfill({
        status: 503,
        json: { message: "Library temporalmente no disponible." },
      }),
    );
    await page.reload();
    await expect(page.getByRole("alert")).toContainText(
      "Library temporalmente no disponible.",
    );
    await expect(
      page.getByText("Loading library…", { exact: true }),
    ).toHaveCount(0);
    await capture("library-error");
    await page.unroute("**/v1/assets");
    await page.getByRole("button", { name: "Retry loading" }).click();
    await expect(
      page.getByRole("heading", { name: "Video library" }),
    ).toBeVisible();
    await page.route("**/dashboard/logout", (route) =>
      route.fulfill({
        status: 503,
        json: { message: "Service no disponible." },
      }),
    );
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText(
      "You are still signed in",
    );
    await capture("logout-error");
    await page.getByRole("link", { name: "My account", exact: true }).click();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText(
      "You are still signed in",
    );
    await page.unroute("**/dashboard/logout");
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Video library" }),
    ).toBeVisible();

    await page.getByRole("link", { name: "Environments", exact: true }).click();
    await page
      .getByLabel("Environment name", { exact: true })
      .fill("Producción QA");
    await page
      .getByRole("button", { name: "Create environment", exact: true })
      .click();
    await expect(
      page.getByLabel("Environment", { exact: true }),
    ).not.toHaveValue(env);
    const targetEnv = await page
      .getByLabel("Environment", { exact: true })
      .inputValue();
    await page.getByRole("link", { name: "API tokens", exact: true }).click();
    const setup = page.getByText("Connect your app with npm", { exact: true });
    await setup.click();
    for (const name of ["@orilla-video/sdk", "@orilla-video/player"]) {
      await expect(
        page.getByRole("link", { name, exact: true }),
      ).toHaveAttribute("href", `https://www.npmjs.com/package/${name}`);
      await expect(
        page.getByRole("button", { name: `Copy install command for ${name}` }),
      ).toBeVisible();
    }
    await setup.click();
    await page.getByLabel("Token name").fill("Aplicación de pruebas");
    await page
      .getByRole("button", { name: "Create token", exact: true })
      .click();
    const secret = await page
      .getByRole("textbox", { name: "Token credentials" })
      .inputValue();
    const id = /Token ID: (.+)/.exec(secret)![1],
      tokenSecret = /Token secret: (.+)/.exec(secret)![1];
    expect(
      (
        await request.get("http://127.0.0.1:4321/video/v1/assets", {
          headers: {
            Authorization:
              "Basic " + Buffer.from(`${id}:${tokenSecret}`).toString("base64"),
          },
        })
      ).status(),
    ).toBe(200);
    await page.getByRole("button", { name: "I saved it" }).click();
    await expect(
      page.getByText("Aplicación de pruebas", { exact: true }),
    ).toBeVisible();
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    await page.screenshot({
      path: "apps/web/.impeccable/review/desktop.png",
      fullPage: true,
      animations: "disabled",
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: "apps/web/.impeccable/review/mobile.png",
      fullPage: true,
      animations: "disabled",
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "Revoke token" }).click();
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(page.getByText("Revoked", { exact: true })).toBeVisible();
    expect(
      (
        await request.get("http://127.0.0.1:4321/video/v1/assets", {
          headers: {
            Authorization:
              "Basic " + Buffer.from(`${id}:${tokenSecret}`).toString("base64"),
          },
        })
      ).status(),
    ).toBe(401);
    await page.getByRole("link", { name: "Webhooks", exact: true }).click();
    await page
      .getByLabel("Destination URL")
      .fill("https://example.com/webhooks");
    await page
      .getByRole("button", { name: "Create webhook", exact: true })
      .click();
    await expect(
      page.getByRole("textbox", { name: "Webhook signing secret" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "I saved it" }).click();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(page.getByText("Paused", { exact: true })).toBeVisible();
    await capture("webhooks");
    await page.getByRole("link", { name: "Team", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Members", exact: true }),
    ).toBeVisible();
    await capture("team");
    await page.getByLabel("Invitee email").fill(invitedEmail);
    await page
      .getByLabel("Invitation role", { exact: true })
      .selectOption("viewer");
    await page.getByRole("button", { name: "Create invitation" }).click();
    const invitation = await page
      .getByRole("textbox", { name: "Invitation link" })
      .inputValue();
    const guest = await browser.newContext();
    const invited = await guest.newPage();
    try {
      await invited.goto(invitation);
      await invited.getByLabel("Your name").fill("Persona invitada");
      await invited.getByLabel("Create a password").fill(password);
      await invited.getByRole("button", { name: "Accept invitation" }).click();
      await expect(
        invited.getByRole("heading", { name: "Video library" }),
      ).toBeVisible();
      await expect(
        invited.getByRole("button", { name: "Upload video", exact: true }),
      ).toHaveCount(0);
      await expect(
        invited.getByRole("link", { name: "API tokens", exact: true }),
      ).toHaveCount(0);
    } finally {
      await guest.close();
    }
    await page.getByRole("button", { name: "I saved it" }).click();
    await page.getByRole("link", { name: "Library", exact: true }).click();
    await mkdir(".local", { recursive: true, mode: 0o700 });
    const source = ".local/session-fixture.mp4";
    await runMediaProcess("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30",
      "-t",
      "3",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "2",
      source,
    ]);
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    await page.getByLabel("Video title").fill("Subido con sesión");
    await page.locator("input[type=file]").first().setInputFiles(source);
    await expect
      .poll(
        async () => {
          const r = await pool.query(
            "SELECT status FROM assets WHERE tenant_id=$1 AND title='Subido con sesión'",
            [targetEnv],
          );
          return r.rows[0]?.status;
        },
        { timeout: 90000 },
      )
      .toBe("ready");
    await openLibraryAsset(page, /Subido con sesión/);
    const video = page.locator("video");
    await expect(video).toBeVisible();
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState), {
        timeout: 20000,
      })
      .toBeGreaterThanOrEqual(2);
    await video.evaluate((el: HTMLVideoElement) => {
      el.muted = true;
      return el.play();
    });
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeGreaterThan(0.5);
    await page
      .getByRole("button", { name: "Delete video", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Delete video", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT status FROM assets WHERE tenant_id=$1 AND title='Subido con sesión'",
              [targetEnv],
            )
          ).rows[0]?.status,
        { timeout: 30000 },
      )
      .toBe("deleted");
    expect(
      await page.evaluate(
        () => JSON.stringify(localStorage) + JSON.stringify(sessionStorage),
      ),
    ).not.toContain(password);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  } finally {
    const assets = await pool.query(
      "SELECT id FROM assets WHERE tenant_id IN(SELECT id FROM environments WHERE organization_id=$1)",
      [org],
    );
    for (const asset of assets.rows) {
      await deletePrefix(`assets/${asset.id}/`);
      for (const table of ["job_outbox", "asset_events", "uploads"])
        await pool.query(`DELETE FROM ${table} WHERE asset_id=$1`, [asset.id]);
      await pool.query("DELETE FROM assets WHERE id=$1", [asset.id]);
    }
    await pool.query(
      "DELETE FROM tenants WHERE id IN(SELECT id FROM environments WHERE organization_id=$1)",
      [org],
    );
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query(
      "DELETE FROM dashboard_users WHERE email=ANY($1::text[])",
      [[email, invitedEmail]],
    );
  }
});
