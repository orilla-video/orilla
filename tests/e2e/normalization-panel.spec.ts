import { returnToLibrary } from "./fixtures/library-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import {
  downloadObject,
  deletePrefix,
  s3,
} from "../../packages/core/infrastructure/storage.js";
import { AbortMultipartUploadCommand } from "@aws-sdk/client-s3";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
const label = "Normalize audio volume";
async function login(page: import("@playwright/test").Page, key: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "Sign in with an API key" }).click();
  await page.getByLabel("API key", { exact: true }).fill(key);
  await page.getByRole("button", { name: "Open library" }).click();
}
// Controlled response gates exercise the real form while keeping these races independent of encoding.
const preparationBytes = Buffer.alloc(1024, 7);
function pendingPreparation(id: string, normalize: boolean) {
  return {
    uploadId: id,
    assetId: `asset-${id}`,
    key: `sources/${id}`,
    s3UploadId: `s3-${id}`,
    sizeBytes: 1024,
    partSize: 8 * 1024 ** 2,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    status: "uploading",
    filename: `${id}.wav`,
    title: id,
    normalizeAudio: normalize,
    normalize_audio: normalize,
    test: false,
    maxResolutionTier: "1440p",
    max_resolution_tier: "1440p",
    fingerprint: createHash("sha256")
      .update(
        Buffer.concat([
          preparationBytes,
          preparationBytes,
          Buffer.from("1024:42"),
        ]),
      )
      .digest("hex"),
  };
}
async function selectPreparation(
  page: import("@playwright/test").Page,
  name: string,
) {
  await page.locator(".file-picker input").evaluate((input, filename) => {
    const data = new DataTransfer();
    data.items.add(
      new File([new Uint8Array(1024).fill(7)], filename, {
        type: "audio/wav",
        lastModified: 42,
      }),
    );
    (input as HTMLInputElement).files = data.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, name);
}
async function preparationLibrary(
  page: import("@playwright/test").Page,
  entries: ReturnType<typeof pendingPreparation>[],
) {
  await page.route("**/v1/assets**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: '{"data":[]}',
    }),
  );
  await page.addInitScript(
    (data) =>
      localStorage.setItem("orilla.pending-uploads.v1", JSON.stringify(data)),
    entries,
  );
  await login(page, "preparation-race-fixture");
  await page.getByRole("button", { name: "Upload video", exact: true }).click();
}
test("failed resume verification blocks file selection until retry or explicit new upload", async ({
  page,
}) => {
  const pending = pendingPreparation("unverified", true);
  await preparationLibrary(page, [pending]);
  await page.route(`**/v1/uploads/${pending.uploadId}`, (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: '{"message":"No se pudo verify. Try again."}',
    }),
  );
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Try again");
  await expect(page.locator(".file-picker input")).toBeDisabled({
    timeout: 5000,
  });
  await expect(page.getByLabel(label, { exact: true })).toBeDisabled();
  await expect(page.locator(".pending-row")).toHaveCount(1);
  await mkdir("apps/web/.impeccable/review", { recursive: true });
  for (const [name, width, height] of [
    ["desktop", 1440, 900],
    ["mobile", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.locator('section[aria-labelledby="upload-heading"]').screenshot({
      path: `apps/web/.impeccable/review/normalization-unverified-${name}.png`,
    });
  }
  await page
    .getByRole("button", { name: "Upload another file", exact: true })
    .click();
  await expect(page.locator(".file-picker input")).toBeEnabled();
  await expect(page.getByLabel(label, { exact: true })).toBeEnabled();
  await expect(page.getByLabel(label, { exact: true })).not.toBeChecked();
});
test("switching resume during the original file verification cannot start the stale upload", async ({
  page,
}) => {
  const a = pendingPreparation("resume-a", true),
    b = pendingPreparation("resume-b", false);
  let release = () => {},
    entered!: () => void,
    finished!: () => void;
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    done = new Promise<void>((r) => {
      finished = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    });
  let reads = 0;
  await preparationLibrary(page, [a, b]);
  await page.route(`**/v1/uploads/${b.uploadId}`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(b),
    }),
  );
  await page.route(`**/v1/uploads/${a.uploadId}`, async (route) => {
    if (++reads === 2) {
      entered();
      await gate;
      try {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(a),
        });
      } catch {
      } finally {
        finished();
      }
    } else
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(a),
      });
  });
  try {
    await page
      .locator(".pending-row")
      .nth(0)
      .getByRole("button", { name: "Resume", exact: true })
      .click();
    await expect(page.getByLabel(label, { exact: true })).toBeChecked();
    await selectPreparation(page, a.filename);
    await started;
    await page
      .locator(".pending-row")
      .nth(1)
      .getByRole("button", { name: "Resume", exact: true })
      .click();
    await expect(page.getByLabel(label, { exact: true })).not.toBeChecked();
    release();
    await done;
    await expect(page.locator(".upload-progress")).toBeHidden({
      timeout: 5000,
    });
    await expect(page.locator(".upload-heading")).toContainText(b.filename);
    await expect(page.getByLabel(label, { exact: true })).toBeDisabled();
    await expect(page.locator(".file-picker input")).toBeEnabled();
  } finally {
    release();
  }
});
test("closing during upload creation retains its pending session without starting a stale file", async ({
  page,
}) => {
  const created = pendingPreparation("created-while-closed", true);
  let release = () => {},
    entered!: () => void,
    finished!: () => void;
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    done = new Promise<void>((r) => {
      finished = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    });
  await preparationLibrary(page, []);
  await page.route("**/v1/uploads", async (route) => {
    expect(route.request().postDataJSON().normalize_audio).toBe(true);
    entered();
    await gate;
    try {
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(created),
      });
    } finally {
      finished();
    }
  });
  try {
    const checkbox = page.getByLabel(label, { exact: true });
    await checkbox.check();
    await selectPreparation(page, created.filename);
    await started;
    await page
      .getByRole("button", { name: "Close upload", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    await checkbox.uncheck();
    release();
    await done;
    await expect(checkbox).toBeEnabled({ timeout: 5000 });
    await expect(checkbox).not.toBeChecked();
    await expect(page.locator(".upload-progress")).toBeHidden();
    await expect(page.locator(".pending-row")).toHaveCount(1);
    expect(
      (
        await page.evaluate(() =>
          JSON.parse(localStorage.getItem("orilla.pending-uploads.v1")!),
        )
      )[0].normalizeAudio,
    ).toBe(true);
  } finally {
    release();
  }
});
test("import normalization survives failed confirmation and uses body-specific idempotency keys", async ({
  page,
}) => {
  const requests: { body: { normalize_audio: boolean }; key: string }[] = [];
  await page.route("**/v1/assets**", async (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: '{"data":[]}',
      });
    requests.push({
      body: route.request().postDataJSON(),
      key: route.request().headers()["idempotency-key"],
    });
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: '{"message":"Could not confirm la importación. Try again."}',
    });
  });
  await login(page, "import-selection-fixture");
  await page.getByRole("button", { name: "Import URL", exact: true }).click();
  const checkbox = page
    .locator(".import-section")
    .getByLabel(label, { exact: true });
  await expect(checkbox).not.toBeChecked({ timeout: 5000 });
  await checkbox.check();
  await page.getByLabel("File URL").fill("https://example.com/source.mp4");
  for (let i = 0; i < 2; i++) {
    await page
      .getByRole("button", { name: "Import video", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText("Try again");
    await expect(checkbox).toBeChecked();
  }
  expect(requests[0].body.normalize_audio).toBe(true);
  expect(requests[1].key).toBe(requests[0].key);
  await checkbox.uncheck();
  await page.getByRole("button", { name: "Import video", exact: true }).click();
  await expect.poll(() => requests.length).toBe(3);
  expect(requests[2].body.normalize_audio).toBe(false);
  expect(requests[2].key).not.toBe(requests[0].key);
  await mkdir("apps/web/.impeccable/review", { recursive: true });
  for (const [name, width, height] of [
    ["desktop", 1440, 900],
    ["mobile", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.locator(".import-section").screenshot({
      path: `apps/web/.impeccable/review/normalization-import-${name}.png`,
    });
  }
});
test("resume reads immutable server settings over conflicting old cache, recovers failure and ignores late selection", async ({
  page,
  request,
}) => {
  const tenant = randomUUID(),
    key = randomBytes(24).toString("hex"),
    headers = { authorization: "Bearer " + key };
  let release: () => void = () => {};
  try {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Normalization resume browser",
    ]);
    await pool.query("INSERT INTO api_keys(tenant_id,key_hash) VALUES($1,$2)", [
      tenant,
      createHash("sha256").update(key).digest("hex"),
    ]);
    const entries = [];
    for (const [i, flag] of [true, false].entries()) {
      const r = await request.post(`${config.publicUrl}/v1/uploads`, {
        headers: { ...headers, "idempotency-key": randomUUID() },
        data: {
          filename: `pending-${i}.wav`,
          title: `Pending ${i}`,
          sizeBytes: 1024,
          contentType: "audio/wav",
          normalize_audio: flag,
          max_resolution_tier: "1440p",
        },
      });
      expect(r.status()).toBe(201);
      entries.push({
        ...(await r.json()),
        filename: `pending-${i}.wav`,
        title: `Pending ${i}`,
        fingerprint: "not-used-until-file-selection",
        ...(i === 0 ? { normalizeAudio: false } : {}),
        maxResolutionTier: "1080p",
      });
    }
    await page.addInitScript(
      (data) =>
        localStorage.setItem("orilla.pending-uploads.v1", JSON.stringify(data)),
      entries,
    );
    await login(page, key);
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    const check = page.getByLabel(label, { exact: true });
    await expect(check).not.toBeChecked({ timeout: 5000 });
    const first = `**/v1/uploads/${entries[0].uploadId}`;
    let failed = false;
    await page.route(first, async (route) => {
      if (!failed) {
        failed = true;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: '{"message":"Could not load el ajuste. Try again."}',
        });
      } else await route.continue();
    });
    await page
      .locator(".pending-row")
      .nth(0)
      .getByRole("button", { name: "Resume", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText("Could not load");
    await expect(page.locator(".pending-row")).toHaveCount(2);
    await page
      .locator(".pending-row")
      .nth(0)
      .getByRole("button", { name: "Resume", exact: true })
      .click();
    await expect(check).toBeChecked();
    await expect(check).toBeDisabled();
    await expect(page.getByLabel("Maximum resolution")).toHaveValue("1440p");
    await page.unroute(first);
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [name, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page
        .locator('section[aria-labelledby="upload-heading"]')
        .screenshot({
          path: `apps/web/.impeccable/review/normalization-resume-${name}.png`,
        });
    }
    let entered!: () => void;
    const started = new Promise<void>((r) => {
        entered = r;
      }),
      gate = new Promise<void>((r) => {
        release = r;
      });
    await page.route(first, async (route) => {
      const response = await route.fetch();
      entered();
      await gate;
      await route.fulfill({ response }).catch(() => {});
    });
    await page
      .locator(".pending-row")
      .nth(0)
      .getByRole("button", { name: "Resume", exact: true })
      .click();
    await started;
    await page
      .locator(".pending-row")
      .nth(1)
      .getByRole("button", { name: "Resume", exact: true })
      .click();
    await expect(check).not.toBeChecked();
    release();
    await page.evaluate(
      () =>
        new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        ),
    );
    await expect(check).not.toBeChecked();
    await expect(check).toBeDisabled();
    await page.unroute(first);
    let closeEntered!: () => void, closeFinished!: () => void;
    const closeStarted = new Promise<void>((r) => {
        closeEntered = r;
      }),
      closedResponse = new Promise<void>((r) => {
        closeFinished = r;
      }),
      closeGate = new Promise<void>((r) => {
        release = r;
      });
    await page.route(first, async (route) => {
      try {
        const response = await route.fetch();
        closeEntered();
        await closeGate;
        await route.fulfill({ response }).catch(() => {});
      } finally {
        closeFinished();
      }
    });
    await page
      .locator(".pending-row")
      .nth(0)
      .getByRole("button", { name: "Resume", exact: true })
      .click();
    await closeStarted;
    await page
      .getByRole("button", { name: "Close upload", exact: true })
      .click();
    release();
    await closedResponse;
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    await expect(page.getByLabel(label, { exact: true })).not.toBeChecked();
  } finally {
    release();
    await page.close();
    for (const u of (
      await pool.query("SELECT * FROM uploads WHERE tenant_id=$1", [tenant])
    ).rows)
      await s3.send(
        new AbortMultipartUploadCommand({
          Bucket: config.bucket,
          Key: u.object_key,
          UploadId: u.s3_id,
        }),
      );
    await pool.query("DELETE FROM uploads WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  }
});
test("enabled normalization on a real Uppy upload produces normalized HLS and preserves original bytes", async ({
  page,
  request,
}) => {
  const tenant = randomUUID(),
    key = randomBytes(24).toString("hex"),
    headers = { authorization: "Bearer " + key },
    dir = await mkdtemp(join(tmpdir(), "normalization-panel-"));
  let id: string | undefined;
  try {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Normalization real panel",
    ]);
    await pool.query("INSERT INTO api_keys(tenant_id,key_hash) VALUES($1,$2)", [
      tenant,
      createHash("sha256").update(key).digest("hex"),
    ]);
    const file = join(dir, "quiet.wav");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc=0.005*sin(2*PI*440*t):s=48000:c=mono",
      "-t",
      "8",
      file,
    ]);
    await login(page, key);
    await page
      .getByRole("button", { name: "Upload video", exact: true })
      .click();
    const check = page.getByLabel(label, { exact: true });
    await expect(check).not.toBeChecked({ timeout: 5000 });
    await check.check();
    await page.locator(".file-picker input").setInputFiles(file);
    await expect
      .poll(
        async () => {
          const row = (
            await pool.query(
              "SELECT id,status FROM assets WHERE tenant_id=$1",
              [tenant],
            )
          ).rows[0];
          id = row?.id;
          return row?.status;
        },
        { timeout: 60000 },
      )
      .toBe("ready");
    await expect(check).toBeChecked();
    await expect(check).toBeDisabled();
    const asset = (await pool.query("SELECT * FROM assets WHERE id=$1", [id]))
      .rows[0];
    expect(asset.compat_settings.normalize_audio).toBe(true);
    const retained = join(dir, "retained.wav");
    await downloadObject(asset.source_key, retained);
    expect(await readFile(retained)).toEqual(await readFile(file));
    const grant = await request.post(
      `${config.publicUrl}/v1/assets/${id}/playback`,
      { headers },
    );
    expect(grant.status()).toBe(200);
    const stats = JSON.parse(
      await runMediaProcess(config.ffmpeg, [
        "-v",
        "error",
        "-i",
        (await grant.json()).url,
        "-af",
        "loudnorm=I=-24:TP=-2:LRA=11:print_format=json:stats_file=-",
        "-f",
        "null",
        "-",
      ]),
    );
    expect(Math.abs(Number(stats.input_i) + 24)).toBeLessThanOrEqual(1);
    await returnToLibrary(page);
    await page
      .getByRole("button", { name: "Upload another file", exact: true })
      .click({ timeout: 5000 });
    await expect(check).not.toBeChecked();
    await expect(check).toBeEnabled();
  } finally {
    await page.close();
    for (const row of (
      await pool.query("SELECT id FROM assets WHERE tenant_id=$1", [tenant])
    ).rows) {
      await request.delete(`${config.publicUrl}/v1/assets/${row.id}`, {
        headers,
      });
      await expect
        .poll(
          async () =>
            (
              await pool.query("SELECT status FROM assets WHERE id=$1", [
                row.id,
              ])
            ).rows[0]?.status,
          { timeout: 60000 },
        )
        .toBe("deleted");
      await deletePrefix(`assets/${row.id}/`);
    }
    for (const table of ["job_outbox", "asset_events"])
      await pool.query(
        `DELETE FROM ${table} WHERE asset_id IN(SELECT id FROM assets WHERE tenant_id=$1)`,
        [tenant],
      );
    await pool.query("DELETE FROM uploads WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    await rm(dir, { recursive: true, force: true });
  }
});
