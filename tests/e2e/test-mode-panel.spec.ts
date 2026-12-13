import {
  openLibraryAsset,
  returnToLibrary,
} from "./fixtures/library-navigation.js";
import { test, expect, type Page } from "@playwright/test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import {
  s3,
  deletePrefix,
} from "../../packages/core/infrastructure/storage.js";
import { AbortMultipartUploadCommand } from "@aws-sdk/client-s3";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
const label = "Create as test";
async function login(page: Page, key: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "Sign in with an API key" }).click();
  await page.getByLabel("API key", { exact: true }).fill(key);
  await page.getByRole("button", { name: "Open library" }).click();
}
async function setup() {
  const tenant = randomUUID(),
    key = randomBytes(24).toString("hex");
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Test mode panel fixture')",
    [tenant],
  );
  await pool.query("INSERT INTO api_keys(tenant_id,key_hash) VALUES($1,$2)", [
    tenant,
    createHash("sha256").update(key).digest("hex"),
  ]);
  return { tenant, key, headers: { authorization: "Bearer " + key } };
}
async function cleanup(tenant: string) {
  for (const u of (
    await pool.query(
      "SELECT * FROM uploads WHERE tenant_id=$1 AND status IN ('creating','uploading')",
      [tenant],
    )
  ).rows)
    if (u.s3_id)
      await s3.send(
        new AbortMultipartUploadCommand({
          Bucket: config.bucket,
          Key: u.object_key,
          UploadId: u.s3_id,
        }),
      );
  for (const a of (
    await pool.query("SELECT id FROM assets WHERE tenant_id=$1", [tenant])
  ).rows)
    await deletePrefix(`assets/${a.id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(
      `DELETE FROM ${table} WHERE asset_id IN(SELECT id FROM assets WHERE tenant_id=$1)`,
      [tenant],
    );
  await pool.query("DELETE FROM uploads WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
}
async function capture(page: Page, state: string) {
  if (process.env.CAPTURE_TEST_MODE_PANEL !== "1") return;
  await mkdir("apps/web/.impeccable/review", { recursive: true });
  for (const [device, width, height] of [
    ["desktop", 1440, 900],
    ["mobile", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    if (state === "upload")
      await expect(page.locator(".uppy-DashboardContent-title")).toHaveText(
        "Upload complete",
      );
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
      await new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r())),
      );
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    const path = `apps/web/.impeccable/review/test-mode-${state}-${device}`;
    await page.screenshot({ path: path + ".png", fullPage: true });
    await writeFile(
      path + ".json",
      JSON.stringify(
        await page.evaluate(() => ({
          viewport: innerWidth,
          document: document.documentElement.scrollWidth,
          scrollY,
          font: getComputedStyle(document.querySelector("h1")!).fontFamily,
        })),
        null,
        2,
      ),
    );
  }
}

test("actual Uppy and URL forms persist test mode, show deadlines and preserve retry identity and normal defaults", async ({
  page,
  request,
}) => {
  page.setDefaultTimeout(6000);
  const f = await setup(),
    dir = await mkdtemp(join(tmpdir(), "orilla-test-panel-"));
  const imports: { body: { test: boolean }; key: string }[] = [];
  try {
    const file = join(dir, "integracion.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=160x90:r=10",
      "-t",
      "12",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      file,
    ]);
    await login(page, f.key);
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    const uploader = page.locator('section[aria-labelledby="upload-heading"]'),
      option = uploader.getByLabel(label, { exact: true });
    await expect(option).not.toBeChecked();
    await option.check();
    await page
      .getByLabel("Video title", { exact: true })
      .fill("Integración temporal");
    await page.locator(".file-picker input").setInputFiles(file);
    await expect
      .poll(
        async () =>
          (
            await pool.query("SELECT status FROM assets WHERE tenant_id=$1", [
              f.tenant,
            ])
          ).rows[0]?.status,
        { timeout: 15000 },
      )
      .toBe("processing");
    await expect(option).toBeDisabled();
    await expect(option).toBeChecked();
    await expect(page.locator(".detail")).toContainText("Test content");
    await returnToLibrary(page);
    await expect(
      page.getByRole("table", {
        name: "Videos in the selected environment",
        exact: true,
      }),
    ).toContainText("Test");
    await openLibraryAsset(page, "Integración temporal");
    const uploaded = (
      await pool.query("SELECT * FROM assets WHERE tenant_id=$1", [f.tenant])
    ).rows[0];
    expect(uploaded.compat_settings.test).toBe(true);
    const expiry = page.locator(".detail time");
    await expect(expiry).toHaveAttribute(
      "datetime",
      new Date(uploaded.test_expires_at).toISOString(),
    );
    await expect(page.locator(".detail")).toContainText("UTC");
    await capture(page, "upload");
    await returnToLibrary(page);
    await page
      .getByRole("button", { name: "Upload another file", exact: true })
      .click();
    await expect(option).not.toBeChecked();
    await expect(option).toBeEnabled();
    await page
      .getByRole("button", { name: "Close upload", exact: true })
      .click();
    await page.getByRole("button", { name: "Import URL", exact: true }).click();
    const form = page.locator(".import-section"),
      importOption = form.getByLabel(label, { exact: true });
    await expect(importOption).not.toBeChecked();
    await importOption.check();
    await page
      .getByLabel("File URL")
      .fill("https://example.com/test-mode-panel.mp4");
    await page
      .getByLabel("Imported video title")
      .fill("Importación verificada");
    await page.route("**/v1/assets/import", async (route) => {
      imports.push({
        body: route.request().postDataJSON(),
        key: route.request().headers()["idempotency-key"],
      });
      if (imports.length <= 4) {
        const actual = await route.fetch();
        expect(actual.status()).toBe(201);
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: '{"message":"Se perdió la confirmación. Try again."}',
        });
      } else await route.continue();
    });
    for (let i = 0; i < 2; i++) {
      await form
        .getByRole("button", { name: "Import video", exact: true })
        .click();
      await expect(form.getByRole("alert")).toContainText("Try again");
      await expect(importOption).toBeChecked();
    }
    expect(imports[0].body.test).toBe(true);
    expect(imports[1].key).toBe(imports[0].key);
    expect(
      (
        await pool.query(
          "SELECT * FROM asset_import_requests WHERE tenant_id=$1",
          [f.tenant],
        )
      ).rowCount,
    ).toBe(1);
    await capture(page, "import");
    await importOption.uncheck();
    await form
      .getByRole("button", { name: "Import video", exact: true })
      .click();
    await expect(form.getByRole("alert")).toContainText("Try again");
    expect(imports[2].body.test).toBe(false);
    expect(imports[2].key).not.toBe(imports[0].key);
    await importOption.check();
    await form
      .getByRole("button", { name: "Import video", exact: true })
      .click();
    await expect(form.getByRole("alert")).toContainText("Try again");
    expect(imports[3].key).toBe(imports[0].key);
    expect(
      (
        await pool.query(
          "SELECT * FROM asset_import_requests WHERE tenant_id=$1",
          [f.tenant],
        )
      ).rowCount,
    ).toBe(2);
    await importOption.uncheck();
    await form
      .getByRole("button", { name: "Import video", exact: true })
      .click();
    await expect(form).toHaveCount(0);
    expect(imports[4].key).toBe(imports[2].key);
    await expect(page.locator(".detail")).not.toContainText("Test content");
    const items = await pool.query(
      "SELECT compat_settings,test_expires_at FROM assets WHERE tenant_id=$1",
      [f.tenant],
    );
    expect(
      items.rows.filter((a) => a.compat_settings.test === true),
    ).toHaveLength(2);
    expect(
      items.rows.filter(
        (a) => a.compat_settings.test === false && a.test_expires_at === null,
      ),
    ).toHaveLength(1);
  } finally {
    await page.close();
    await cleanup(f.tenant);
    await rm(dir, { recursive: true, force: true });
  }
});

test("resume verifies test mode from the server, blocks unknown and changed mode and resets new uploads", async ({
  page,
  request,
}) => {
  page.setDefaultTimeout(6000);
  const f = await setup(),
    entries: any[] = [];
  let firstReads = 0,
    newCreates = 0;
  try {
    for (const [i, testMode] of [true, false].entries()) {
      const r = await request.post(config.publicUrl + "/v1/uploads", {
        headers: { ...f.headers, "idempotency-key": randomUUID() },
        data: {
          filename: `pending-${i}.wav`,
          title: `Pending ${i}`,
          sizeBytes: 1024,
          contentType: "audio/wav",
          normalize_audio: false,
          max_resolution_tier: "1080p",
          test: testMode,
        },
      });
      expect(r.status()).toBe(201);
      entries.push({
        ...(await r.json()),
        filename: `pending-${i}.wav`,
        title: `Pending ${i}`,
        fingerprint: createHash("sha256")
          .update(
            Buffer.concat([
              Buffer.alloc(1024, 7),
              Buffer.alloc(1024, 7),
              Buffer.from("1024:42"),
            ]),
          )
          .digest("hex"),
        testMode: i === 0 ? false : undefined,
        audioOnly: true,
      });
    }
    await page.addInitScript(
      (data) =>
        localStorage.setItem("orilla.pending-uploads.v1", JSON.stringify(data)),
      entries,
    );
    await page.route(`**/v1/uploads/${entries[0].uploadId}`, async (route) => {
      const response = await route.fetch(),
        body = await response.json();
      firstReads++;
      if (firstReads === 1) delete body.test;
      if (firstReads === 3) body.test = false;
      await route.fulfill({ response, json: body });
    });
    page.on("request", (r) => {
      if (r.method() === "POST" && new URL(r.url()).pathname === "/v1/uploads")
        newCreates++;
    });
    await login(page, f.key);
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    const mode = page.getByLabel(label, { exact: true });
    await page
      .getByRole("button", { name: "Resume", exact: true })
      .nth(0)
      .click();
    await expect(page.getByRole("alert")).toContainText("verify");
    await expect(page.locator(".file-picker input")).toBeDisabled();
    await expect(mode).toBeDisabled();
    await page
      .getByRole("button", { name: "Resume", exact: true })
      .nth(0)
      .click();
    await expect(mode).toBeChecked();
    await expect(mode).toBeDisabled();
    await expect(page.locator(".file-picker input")).toBeEnabled();
    await expect(page.getByLabel("Maximum resolution")).toHaveCount(0);
    await page.locator(".file-picker input").evaluate((input, name) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File([new Uint8Array(1024).fill(7)], name, {
          type: "audio/wav",
          lastModified: 42,
        }),
      );
      (input as HTMLInputElement).files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, entries[0].filename);
    await expect(page.getByRole("alert")).toContainText("verify");
    expect(newCreates).toBe(0);
    expect(firstReads).toBe(3);
    await page
      .getByRole("button", { name: "Resume", exact: true })
      .nth(1)
      .click();
    await expect(mode).not.toBeChecked();
    await expect(mode).toBeDisabled();
    await page
      .getByRole("button", { name: "Upload another file", exact: true })
      .click();
    await expect(mode).not.toBeChecked();
    await expect(mode).toBeEnabled();
  } finally {
    await page.close();
    await cleanup(f.tenant);
  }
});

test("readers see real and unavailable deadlines without creation controls or invented dates", async ({
  page,
}) => {
  page.setDefaultTimeout(6000);
  const org = randomUUID(),
    tenant = randomUUID(),
    user = randomUUID(),
    session = randomBytes(32).toString("base64url"),
    ids = [randomUUID(), randomUUID(), randomUUID()],
    deadline = new Date(Date.now() + 1800000).toISOString();
  const { digest } = await import(
    "../../apps/api/src/modules/identity/session.js"
  );
  const writes: string[] = [];
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Tests del panel')",
      [org],
    );
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Test mode panel reader fixture')",
      [tenant],
    );
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Principal')",
      [tenant, org],
    );
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Lector de pruebas','synthetic')",
      [user, user + "@test-mode-panel.example.test"],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
      [org, user],
    );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,'unused',now()+interval '1 hour')",
      [digest(session), user],
    );
    for (const [id, index] of ids.map((id, i) => [id, i] as const)) {
      await pool.query(
        "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,compat_settings) VALUES($1,$2,$3,$4,'fixture.mp4','errored','fixture/source',1,$5)",
        [
          id,
          tenant,
          randomUUID(),
          ["Temporal con plazo", "Temporal sin fecha", "Content permanente"][
            index
          ],
          JSON.stringify({ test: index < 2 }),
        ],
      );
      await pool.query("UPDATE assets SET test_expires_at=$2 WHERE id=$1", [
        id,
        index === 0 ? deadline : null,
      ]);
    }
    await page.context().addCookies([
      {
        name: "orilla_session",
        value: session,
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    page.on("request", (r) => {
      if (new URL(r.url()).pathname.startsWith("/v1/") && r.method() !== "GET")
        writes.push(r.url());
    });
    await page.goto("/");
    await openLibraryAsset(page, "Temporal con plazo");
    await expect(page.locator(".detail")).toContainText("Test content");
    await expect(page.locator(".detail time")).toHaveAttribute(
      "datetime",
      deadline,
    );
    await expect(
      page.getByRole("button", { name: "Upload video", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Import URL", exact: true }),
    ).toHaveCount(0);
    await openLibraryAsset(page, "Temporal sin fecha");
    await expect(page.locator(".detail")).toContainText(
      "Expiration unavailable",
    );
    await expect(page.locator(".detail time")).toHaveCount(0);
    await openLibraryAsset(page, "Content permanente");
    await expect(page.locator(".detail")).not.toContainText("Test content");
    await expect(page.locator(".detail time")).toHaveCount(0);
    expect(writes).toEqual([]);
  } finally {
    await page.close();
    await cleanup(tenant);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});
