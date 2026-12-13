import { selectMainNavigation } from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { PutObjectCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { pool } from "../../packages/core/infrastructure/db.js";
import { s3 } from "../../packages/core/infrastructure/storage.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { createPlaybackSigner } from "../../packages/core/assets/playback.js";
import {
  beginDeliveryReceipt,
  finishDeliveryReceipt,
  stopDeliveryReceipts,
} from "../../packages/core/usage/usage.js";

test("readers inspect real delivery and worker storage, recover loading errors and switch environments", async ({
  page,
}) => {
  test.setTimeout(150000);
  page.setDefaultTimeout(8000);
  const org = randomUUID(),
    env = randomUUID(),
    empty = randomUUID(),
    user = randomUUID(),
    asset = randomUUID(),
    playback = randomUUID();
  const email = `usage-${user}@example.test`,
    password = "Usage browser fixture123!",
    prefix = `assets/${asset}/`;
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Usage browser fixture')",
      [org],
    );
    for (const [id, name] of [
      [env, "Usage principal"],
      [empty, "Sin videos"],
    ]) {
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Usage browser fixture')",
        [id],
      );
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
        [id, org, name],
      );
    }
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector de consumo',$3)",
      [user, email, await hashPassword(password)],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
      [org, user],
    );
    await pool.query(
      "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files) VALUES($1,$2,$3,'Usage de prueba','fixture.mp4','ready',$4,3,$5,$6)",
      [
        asset,
        env,
        playback,
        prefix + "source",
        prefix + "outputs",
        JSON.stringify(["blob.m4s"]),
      ],
    );
    for (const [key, body] of [
      ["source", Buffer.alloc(3)],
      ["outputs/blob.m4s", Buffer.from("usage-body")],
    ] as const)
      await s3.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: prefix + key,
          Body: body,
        }),
      );
    const grant = await createPlaybackSigner(config.signingSecret).sign(
      { assetId: asset, tenantId: env, playbackId: playback, generation: 1 },
      90,
    );
    const url = `http://127.0.0.1:4321/media/${playback}/1/blob.m4s?token=${encodeURIComponent(grant)}`;
    for (const headers of [{}, { range: "bytes=0-1" }] as Record<
      string,
      string
    >[]) {
      const response = await fetch(url, { headers });
      expect(response.ok).toBe(true);
      await response.arrayBuffer();
    }
    const identity = { tenantId: env, assetId: asset, generation: 1 };
    await beginDeliveryReceipt(identity, {
      kind: "segment",
      expectedBytes: 9,
      durationMs: null,
      tier: null,
    });
    const interrupted = (await beginDeliveryReceipt(identity, {
      kind: "segment",
      expectedBytes: 8,
      durationMs: null,
      tier: null,
    }))!;
    await finishDeliveryReceipt(interrupted, {
      outcome: "incomplete",
      expectedBytes: 8,
      observedBytes: 1,
      confirmedBytes: null,
      reason: "client_close",
    });
    let fail = true;
    await page.route("**/v1/usage?*", async (route) => {
      if (fail) {
        fail = false;
        await route.fulfill({
          status: 503,
          json: { message: "Synthetic usage unavailable" },
        });
      } else await route.continue();
    });
    await page.goto("/");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByLabel("Environment", { exact: true }).selectOption(env);
    await selectMainNavigation(page, "Usage");
    const region = page.getByRole("region", {
      name: "Environment usage",
      exact: true,
    });
    await expect(region.getByRole("alert")).toContainText(
      "Could not load usage",
    );
    await region
      .getByRole("button", { name: "Retry usage", exact: true })
      .click();
    const table = region.getByRole("table", {
        name: "Usage by video",
        exact: true,
      }),
      row = table.getByRole("row").filter({
        has: page.getByRole("cell", {
          name: "Usage de prueba",
          exact: true,
        }),
      });
    await expect(row).toContainText("12 B");
    await expect(row).toContainText("1 incomplete");
    await expect(row).toContainText("1 pending");
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT bytes FROM video_storage_usage WHERE asset_id=$1",
              [asset],
            )
          ).rows[0]?.bytes,
        { timeout: 90000 },
      )
      .toBe("13");
    await region
      .getByRole("button", { name: "Refresh usage", exact: true })
      .click();
    await expect(row).toContainText("13 B");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(row).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      const path = test.info().outputPath(`usage-${width}.png`);
      await region.screenshot({ path });
      await test
        .info()
        .attach(`usage-${width}`, { path, contentType: "image/png" });
    }
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    await selectMainNavigation(page, "Usage");
    await expect(region).toContainText(
      "There are no videos in this environment yet.",
    );
    await expect(
      region.getByRole("cell", { name: "Usage de prueba", exact: true }),
    ).toHaveCount(0);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await stopDeliveryReceipts();
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: config.bucket,
        Delete: {
          Objects: ["source", "outputs/blob.m4s"].map((key) => ({
            Key: prefix + key,
          })),
        },
      }),
    );
    await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [env, empty],
    ]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});
