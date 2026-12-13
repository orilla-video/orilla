import {
  openLibraryAsset,
  returnToLibrary,
} from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";

test("URL import from panel survives a lost response, plays real HLS and edits metadata", async ({
  page,
  browser,
}) => {
  test.setTimeout(240000);
  page.setDefaultTimeout(15000);
  const org = randomUUID(),
    env = randomUUID(),
    user = randomUUID(),
    viewer = randomUUID();
  const email = `media-${randomUUID()}@example.test`,
    viewerEmail = `viewer-${randomUUID()}@example.test`,
    password = "Media browser fixture 123!";
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
    org,
    "Gestión de pruebas",
  ]);
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    env,
    "Gestión de pruebas",
  ]);
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
    [env, org, "Desarrollo"],
  );
  for (const [id, address, name, role] of [
    [user, email, "Operador de pruebas", "admin"],
    [viewer, viewerEmail, "Lector de pruebas", "viewer"],
  ]) {
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
      [id, address, name, await hashPassword(password)],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
      [org, id, role],
    );
  }
  const capture = async (name: string) => {
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [suffix, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => scrollTo(0, 0));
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
  try {
    await page.goto("/");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: "Import URL", exact: true }).click();
    await expect(page.getByLabel("File URL")).toBeFocused();
    await page.getByLabel("File URL").fill("http://127.0.0.1/private.mp4");
    await page
      .getByRole("button", { name: "Import video", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText("public HTTP(S) URL");
    await page
      .getByLabel("File URL")
      .fill("https://muxed.s3.amazonaws.com/leds.mp4");
    await page
      .getByLabel("Imported video title")
      .fill("Imported video de prueba");
    await capture("import-form");
    let dropped = false;
    const keys: string[] = [];
    await page.route("**/v1/assets/import", async (route) => {
      keys.push(route.request().headers()["idempotency-key"]);
      if (!dropped) {
        dropped = true;
        const received = await route.fetch();
        expect(received.status()).toBe(201);
        await route.abort("failed");
      } else await route.continue();
    });
    await page
      .getByRole("button", { name: "Import video", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText("Could not confirm");
    await capture("import-retry");
    await page
      .getByRole("button", { name: "Import video", exact: true })
      .click();
    await expect(page.locator("h1#detail-title")).toHaveText(
      "Imported video de prueba",
    );
    await returnToLibrary(page);
    await expect(
      page.getByRole("status").filter({ hasText: "Import started" }),
    ).toBeVisible();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    const rows = await pool.query("SELECT id FROM assets WHERE tenant_id=$1", [
      env,
    ]);
    expect(rows.rowCount).toBe(1);
    const assetId = rows.rows[0].id;
    await openLibraryAsset(page, /Imported video de prueba/);
    await expect(
      page.getByRole("heading", {
        name: "Imported video de prueba",
        exact: true,
      }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Edit details", exact: true })
      .click();
    await page.getByLabel("Title", { exact: true }).fill("Video renombrado");
    await page.getByLabel("Creator ID", { exact: true }).fill("creador-42");
    await page.getByLabel("External ID", { exact: true }).fill("catalogo-108");
    await page
      .getByLabel("Custom reference", { exact: true })
      .fill("curso-inicial");
    await capture("metadata-edit");
    await page
      .getByRole("button", { name: "Save details", exact: true })
      .click();
    await expect(
      page.getByText("Details saved.", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Video renombrado", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Edit details", exact: true })
      .click();
    await page.getByLabel("Title", { exact: true }).fill("Cambio cancelado");
    await page.getByRole("button", { name: "Cancel editing" }).click();
    await expect(
      page.getByRole("heading", { name: "Video renombrado", exact: true }),
    ).toBeVisible();
    await expect
      .poll(
        async () =>
          (await pool.query("SELECT status FROM assets WHERE id=$1", [assetId]))
            .rows[0].status,
        { timeout: 150000 },
      )
      .toBe("ready");
    const video = page.locator("video");
    await expect(video).toBeVisible();
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState), {
        timeout: 15000,
      })
      .toBeGreaterThanOrEqual(2);
    await video.evaluate((el: HTMLVideoElement) => {
      el.muted = true;
      return el.play();
    });
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeGreaterThan(0.5);
    await video.evaluate((el: HTMLVideoElement) => el.pause());
    await capture("import-ready");
    await page.reload();
    await page.getByRole("button", { name: /Video renombrado/ }).click();
    await expect(page.getByText("catalogo-108", { exact: true })).toBeVisible();
    const guest = await browser.newContext();
    try {
      const reader = await guest.newPage();
      await reader.goto("/");
      await reader
        .getByLabel("Email address", { exact: true })
        .fill(viewerEmail);
      await reader.getByLabel("Password", { exact: true }).fill(password);
      await reader
        .getByRole("button", { name: "Sign in", exact: true })
        .click();
      await reader.getByRole("button", { name: /Video renombrado/ }).click();
      await expect(
        reader.getByRole("button", { name: "Import URL", exact: true }),
      ).toHaveCount(0);
      await expect(
        reader.getByRole("button", { name: "Edit details", exact: true }),
      ).toHaveCount(0);
      await expect(
        reader.getByText("catalogo-108", { exact: true }),
      ).toBeVisible();
    } finally {
      await guest.close();
    }
    await page
      .getByRole("button", { name: "Delete video", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Delete video", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await pool.query("SELECT status FROM assets WHERE id=$1", [assetId]))
            .rows[0].status,
        { timeout: 30000 },
      )
      .toBe("deleted");
  } finally {
    // Fence any active encoder before removing the isolated fixture environment.
    await pool.query(
      "UPDATE assets SET status='deleting',generation=generation+1 WHERE tenant_id=$1 AND status NOT IN ('deleted','deleting')",
      [env],
    );
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT count(*) FROM assets WHERE tenant_id=$1 AND processing_token IS NOT NULL",
              [env],
            )
          ).rows[0].count,
        { timeout: 30000 },
      )
      .toBe("0");
    const assets = await pool.query(
      "SELECT id FROM assets WHERE tenant_id=$1",
      [env],
    );
    for (const a of assets.rows) {
      await deletePrefix(`assets/${a.id}/`);
      for (const t of ["job_outbox", "asset_events"])
        await pool.query(`DELETE FROM ${t} WHERE asset_id=$1`, [a.id]);
    }
    await pool.query("DELETE FROM assets WHERE tenant_id=$1", [env]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [env]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=ANY($1::uuid[])", [
      [user, viewer],
    ]);
  }
});
