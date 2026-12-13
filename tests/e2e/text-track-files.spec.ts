import {
  openLibraryAsset,
  selectDetailTab,
} from "./fixtures/library-navigation.js";
import { test, expect, type Page } from "@playwright/test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { JobWithMetadata } from "pg-boss";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import {
  digest,
  csrfFor,
} from "../../apps/api/src/modules/identity/session.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { processEncoding } from "../../apps/worker/src/index.js";
import { processTrack } from "../../apps/worker/src/jobs/tracks.js";
import {
  uploadFile,
  deletePrefix,
} from "../../packages/core/infrastructure/storage.js";
import { abortTrackMultipart } from "../../packages/core/assets/track-uploads.js";
import { choose } from "./fixtures/player-controls.js";

const org = randomUUID(),
  env = randomUUID(),
  admin = randomUUID(),
  viewer = randomUUID();
const session = randomBytes(32).toString("base64url"),
  readerSession = randomBytes(32).toString("base64url");
const srt = Buffer.from(
  "1\n00:00:00,000 --> 00:00:03,500\nHola desde archivo local\n",
);
const vtt = Buffer.from(
  "WEBVTT\n\n00:00:00.000 --> 00:00:03.500\nPrimer capítulo\n",
);
let dir: string;
const assets: string[] = [];
const job = (id: string) =>
  ({
    data: { trackId: id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  }) as JobWithMetadata<{ trackId: string; generation: number }>;
const sourceFile = (buffer = srt, name = "es.srt") => ({
  name,
  mimeType: "application/x-subrip",
  buffer,
});
async function seed() {
  const id = randomUUID();
  assets.push(id);
  const bytes = (await readFile(join(dir, "source.mp4"))).length;
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,mux_managed) VALUES($1,$2,$3,$4,'source.mp4','processing',$5,$6,true)",
    [
      id,
      env,
      randomUUID(),
      "Texto local " + assets.length,
      `assets/${id}/source`,
      bytes,
    ],
  );
  await uploadFile(`assets/${id}/source`, join(dir, "source.mp4"));
  await processEncoding({
    data: { assetId: id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ assetId: string; generation: number }>);
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
      .status,
  ).toBe("ready");
  return id;
}
const row = (page: Page, name: string) =>
  page
    .getByRole("region", { name: "Subtitles and chapters", exact: true })
    .getByRole("listitem", { name, exact: true });
const form = (page: Page) =>
  page.getByRole("form", { name: "Add text track", exact: true });
async function open(page: Page, id: string) {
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
  await page.goto("/");
  await openLibraryAsset(page, "Texto local " + (assets.indexOf(id) + 1));
  await selectDetailTab(page, "Tracks and subtitles");
}
async function fileForm(page: Page, name: string) {
  await page.getByRole("button", { name: "Add track", exact: true }).click();
  await form(page).getByRole("radio", { name: "File", exact: true }).check();
  await form(page).getByLabel("Track name", { exact: true }).fill(name);
  await form(page)
    .getByLabel("Text file", { exact: true })
    .setInputFiles(sourceFile());
}
async function trackId(asset: string, name: string) {
  return (
    await pool.query(
      "SELECT id FROM text_tracks WHERE asset_id=$1 AND name=$2",
      [asset, name],
    )
  ).rows[0]?.id as string;
}
async function capture(page: Page, state: string) {
  if (process.env.CAPTURE_TEXT_FILES !== "1") return;
  await mkdir("apps/web/.impeccable/review", { recursive: true });
  for (const [device, width, height] of [
    ["desktop", 1440, 900],
    ["mobile", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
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
    await page.screenshot({
      path: `apps/web/.impeccable/review/text-files-${state}-${device}.png`,
      fullPage: true,
      animations: "disabled",
    });
    await writeFile(
      `apps/web/.impeccable/review/text-files-${state}-${device}.json`,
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
  await page.setViewportSize({ width: 1440, height: 900 });
}
test.beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "text-file-panel-"));
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=10",
    "-t",
    "4",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(dir, "source.mp4"),
  ]);
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Archivos de text track del panel')",
    [org],
  );
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Text file panel fixture')",
    [env],
  );
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Principal')",
    [env, org],
  );
  for (const [id, role, token] of [
    [admin, "admin", session],
    [viewer, "viewer", readerSession],
  ]) {
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,'synthetic')",
      [
        id,
        id + "@text-file-panel.example.test",
        role === "admin" ? "Operador de pistas" : "Lector de pistas",
      ],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
      [org, id, role],
    );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [digest(token), id, digest(csrfFor(token))],
    );
  }
});
test.afterAll(async () => {
  try {
    for (const t of (
      await pool.query(
        "SELECT t.id FROM text_tracks t JOIN assets a ON a.id=t.asset_id WHERE a.tenant_id=$1",
        [env],
      )
    ).rows)
      await abortTrackMultipart(t.id);
    for (const id of assets) await deletePrefix(`assets/${id}/`);
    for (const table of ["job_outbox", "asset_events"])
      await pool.query(
        `DELETE FROM ${table} WHERE asset_id IN (SELECT id FROM assets WHERE tenant_id=$1)`,
        [env],
      );
    await pool.query("DELETE FROM uploads WHERE tenant_id=$1", [env]);
    await pool.query("DELETE FROM assets WHERE tenant_id=$1", [env]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [env]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=ANY($1::uuid[])", [
      [admin, viewer],
    ]);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

test("uploads local subtitles and chapters with actual S3/cues and reader isolation", async ({
  page,
  browser,
}) => {
  page.setDefaultTimeout(10000);
  const id = await seed();
  await open(page, id);
  await fileForm(page, "Español local");
  await form(page)
    .getByLabel("Text file", { exact: true })
    .setInputFiles(sourceFile(Buffer.alloc(5242881), "large.srt"));
  await form(page)
    .getByRole("button", { name: "Upload track", exact: true })
    .click();
  await expect(form(page).getByRole("alert")).toContainText("5 MiB");
  expect(await trackId(id, "Español local")).toBeUndefined();
  await form(page)
    .getByLabel("Text file", { exact: true })
    .setInputFiles(sourceFile());
  await form(page).getByLabel("Includes sounds and speaker names (CC)").check();
  await form(page)
    .getByRole("button", { name: "Upload track", exact: true })
    .click();
  await expect(form(page)).toHaveCount(0);
  const t = await trackId(id, "Español local");
  expect(t).toBeTruthy();
  await processTrack(job(t));
  await expect(row(page, "Español local")).toContainText("Ready");
  await choose(page, "Captions", "Español local");
  const video = page.locator(".detail video");
  await expect
    .poll(() =>
      video.evaluate((v: HTMLVideoElement) =>
        Array.from(v.textTracks).some((t) =>
          Array.from(t.cues ?? []).some((c) =>
            (c as VTTCue).text.includes("Hola desde archivo local"),
          ),
        ),
      ),
    )
    .toBe(true);
  await fileForm(page, "Chapters locales");
  await form(page).getByLabel("Track type").selectOption("chapters");
  await expect(
    form(page).getByLabel("Includes sounds and speaker names (CC)"),
  ).toHaveCount(0);
  await form(page)
    .getByLabel("Text file", { exact: true })
    .setInputFiles(sourceFile(vtt, "chapters.vtt"));
  await form(page)
    .getByRole("button", { name: "Upload track", exact: true })
    .click();
  await expect(form(page)).toHaveCount(0);
  await processTrack(job(await trackId(id, "Chapters locales")));
  await expect(row(page, "Chapters locales")).toContainText("Ready");
  await fileForm(page, "Otra pista");
  await capture(page, "form");
  await form(page).getByRole("button", { name: "Close", exact: true }).click();
  const reader = await browser.newContext();
  try {
    await reader.addCookies([
      {
        name: "orilla_session",
        value: readerSession,
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    const p = await reader.newPage();
    await p.goto("/");
    await openLibraryAsset(p, "Texto local " + assets.length);
    await selectDetailTab(p, "Tracks and subtitles");
    await expect(row(p, "Español local")).toContainText("Ready");
    await expect(
      p.getByRole("button", { name: "Add track", exact: true }),
    ).toHaveCount(0);
    const response = await reader.request.post(
      `http://127.0.0.1:5178/v1/assets/${id}/text-uploads`,
      {
        headers: {
          Origin: "http://127.0.0.1:5178",
          "X-Environment-ID": env,
          "X-CSRF-Token": csrfFor(readerSession),
        },
        data: {
          filename: "reader.vtt",
          sizeBytes: 1,
          contentType: "text/vtt",
          fingerprint: "a".repeat(64),
          text_type: "subtitles",
          language_code: "en",
        },
      },
    );
    expect(response.status()).toBe(403);
  } finally {
    await reader.close();
  }
});

test("recovers lost reservation and final confirmation, validates resume and fences cancellation", async ({
  page,
}) => {
  page.setDefaultTimeout(10000);
  const id = await seed();
  await open(page, id);
  let lost = false;
  await page.route(`**/v1/assets/${id}/text-uploads`, async (r) => {
    if (!lost) {
      lost = true;
      expect((await r.fetch()).status()).toBe(201);
      await r.abort("failed");
    } else await r.continue();
  });
  await fileForm(page, "Recuperable");
  await form(page)
    .getByRole("button", { name: "Upload track", exact: true })
    .click();
  await expect(form(page).getByRole("alert")).toContainText(
    "Could not confirm",
  );
  await form(page).getByRole("button", { name: "Close", exact: true }).click();
  await expect(row(page, "Recuperable")).toContainText("Upload pending");
  await row(page, "Recuperable")
    .getByRole("button", { name: /Resume upload/ })
    .click();
  const resume = page.getByRole("form", {
    name: "Resume text track",
    exact: true,
  });
  await expect(resume.getByLabel("Track name", { exact: true })).toBeDisabled();
  const wrong = Buffer.from(srt);
  wrong[wrong.length - 3] = 65;
  await resume
    .getByLabel("Text file", { exact: true })
    .setInputFiles(sourceFile(wrong));
  await resume
    .getByRole("button", { name: "Resume track", exact: true })
    .click();
  await expect(resume.getByRole("alert")).toContainText("does not match");
  await capture(page, "resume");
  let putCount = 0,
    missingCallback = true;
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().includes("uploadId=")) putCount++;
  });
  await page.route("**/v1/uploads/*/complete", async (r) => {
    if (missingCallback && putCount > 0) {
      missingCallback = false;
      await r.abort("failed");
    } else await r.continue();
  });
  await resume
    .getByLabel("Text file", { exact: true })
    .setInputFiles(sourceFile());
  await resume
    .getByRole("button", { name: "Resume track", exact: true })
    .click();
  await expect(resume).toContainText("File uploaded; confirmation pending");
  const uploadedParts = putCount;
  expect(uploadedParts).toBe(1);
  await resume.getByRole("button", { name: "Close", exact: true }).click();
  await row(page, "Recuperable")
    .getByRole("button", { name: /Resume upload/ })
    .click();
  await resume
    .getByLabel("Text file", { exact: true })
    .setInputFiles(sourceFile());
  await resume
    .getByRole("button", { name: "Resume track", exact: true })
    .click();
  await expect(resume).toHaveCount(0);
  expect(putCount).toBe(uploadedParts);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM text_tracks WHERE asset_id=$1 AND name='Recuperable'",
        [id],
      )
    ).rows[0].n,
  ).toBe(1);
  await page.unrouteAll({ behavior: "wait" });
  let release = () => {};
  let entered!: () => void;
  const ready = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  await page.route("**/v1/uploads/*/sign", async (r) => {
    if (r.request().postDataJSON().method === "PUT") {
      const response = await r.fetch();
      entered();
      await gate;
      await r.fulfill({ response }).catch(() => {});
    } else await r.continue();
  });
  let cancelLost = false;
  await page.route("**/v1/uploads/*", async (r) => {
    if (r.request().method() === "DELETE" && !cancelLost) {
      cancelLost = true;
      expect((await r.fetch()).status()).toBe(202);
      await r.abort("failed");
    } else await r.continue();
  });
  try {
    await fileForm(page, "Cancelación recuperable");
    await form(page)
      .getByRole("button", { name: "Upload track", exact: true })
      .click();
    await ready;
    await form(page)
      .getByRole("button", { name: "Cancel text upload", exact: true })
      .click();
    await expect(
      form(page).getByRole("button", {
        name: "Retry cancellation",
        exact: true,
      }),
    ).toBeEnabled();
    release();
    await expect(
      form(page).getByRole("button", {
        name: "Retry upload",
        exact: true,
      }),
    ).toHaveCount(0);
    await form(page)
      .getByRole("button", { name: "Retry cancellation", exact: true })
      .click();
    await expect(form(page)).toHaveCount(0);
    await expect(
      page.getByRole("region", { name: "Subtitles and chapters", exact: true }),
    ).toContainText("Upload canceled");
    expect(
      (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
        .status,
    ).toBe("ready");
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("preserves URL/edit/delete and ignores a late accepted file after switching detail", async ({
  page,
}) => {
  page.setDefaultTimeout(10000);
  const id = await seed(),
    other = await seed();
  await open(page, id);
  await page.getByRole("button", { name: "Add track", exact: true }).click();
  const current = form(page);
  await expect(current.getByLabel("Text file URL")).toBeFocused();
  await current
    .getByLabel("Text file URL")
    .fill("https://captions.example/text.vtt");
  await current.getByLabel("Track name", { exact: true }).fill("Texto URL");
  await current
    .getByRole("button", { name: "Create track", exact: true })
    .click();
  await expect(current).toHaveCount(0);
  await processTrack(
    job(await trackId(id, "Texto URL")),
    async (_url, path) => {
      await writeFile(path, vtt);
      return vtt.length;
    },
  );
  await expect(row(page, "Texto URL")).toContainText("Ready");
  await row(page, "Texto URL")
    .getByRole("button", { name: /Edit track/ })
    .click();
  const edit = page.getByRole("form", {
    name: "Edit text track",
    exact: true,
  });
  await edit.getByLabel("Track name", { exact: true }).fill("Texto editado");
  await edit.getByLabel("Track reference (optional)").fill("reference");
  await edit.getByRole("button", { name: "Save track", exact: true }).click();
  await expect(row(page, "Texto editado")).toBeVisible();
  await row(page, "Texto editado")
    .getByRole("button", { name: /Delete track/ })
    .click();
  await page.getByRole("button", { name: "Delete track", exact: true }).click();
  await expect(row(page, "Texto editado")).toHaveCount(0);
  let release = () => {};
  let entered!: () => void;
  const accepted = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  await page.route(`**/v1/assets/${id}/text-uploads`, async (r) => {
    const response = await r.fetch();
    entered();
    await gate;
    await r.fulfill({ response }).catch(() => {});
  });
  let parts = 0;
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().includes("uploadId=")) parts++;
  });
  try {
    await fileForm(page, "Accepted al cerrar");
    await current
      .getByRole("button", { name: "Upload track", exact: true })
      .click();
    await accepted;
    await openLibraryAsset(page, "Texto local " + (assets.indexOf(other) + 1));
    await selectDetailTab(page, "Tracks and subtitles");
    release();
    await expect(current).toHaveCount(0);
    await openLibraryAsset(page, "Texto local " + (assets.indexOf(id) + 1));
    await selectDetailTab(page, "Tracks and subtitles");
    await expect(row(page, "Accepted al cerrar")).toContainText(
      "Upload pending",
    );
    expect(parts).toBe(0);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("reuses an existing multipart part and exposes expired pending sessions accurately", async ({
  page,
}) => {
  page.setDefaultTimeout(10000);
  const id = await seed();
  await open(page, id);
  const headers = {
    Origin: "http://127.0.0.1:5178",
    "X-Environment-ID": env,
    "X-CSRF-Token": csrfFor(session),
    "Idempotency-Key": randomUUID(),
  };
  const data = {
    filename: "es.srt",
    sizeBytes: srt.length,
    contentType: "application/x-subrip",
    fingerprint: createHash("sha256").update(srt).digest("hex"),
    text_type: "subtitles",
    language_code: "es",
    name: "Parte conservada",
  };
  const reservation = await page.request.post(`/v1/assets/${id}/text-uploads`, {
    headers,
    data,
  });
  expect(reservation.status()).toBe(201);
  const u = await reservation.json();
  const signature = await page.request.post(`/v1/uploads/${u.uploadId}/sign`, {
    headers,
    data: { method: "PUT", key: u.key, uploadId: u.s3UploadId, partNumber: 1 },
  });
  expect(signature.status()).toBe(200);
  const part = await fetch((await signature.json()).url, {
    method: "PUT",
    body: new Uint8Array(srt),
    headers: { "content-length": String(srt.length) },
  });
  expect(part.ok).toBe(true);
  let resent = 0;
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().includes("uploadId=")) resent++;
  });
  await row(page, "Parte conservada")
    .getByRole("button", { name: /Resume upload/ })
    .click();
  const resume = page.getByRole("form", {
    name: "Resume text track",
    exact: true,
  });
  await resume
    .getByLabel("Text file", { exact: true })
    .setInputFiles(sourceFile());
  await resume
    .getByRole("button", { name: "Resume track", exact: true })
    .click();
  await expect(resume).toHaveCount(0);
  expect(resent).toBe(0);
  expect(
    (await pool.query("SELECT status FROM uploads WHERE id=$1", [u.uploadId]))
      .rows[0].status,
  ).toBe("completed");
  await processTrack(job(u.trackId));
  await expect(row(page, "Parte conservada")).toContainText("Ready");
  const expiring = await page.request.post(`/v1/assets/${id}/text-uploads`, {
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    data: { ...data, name: "Subida caducada" },
  });
  expect(expiring.status()).toBe(201);
  await pool.query(
    "UPDATE uploads SET expires_at=now()-interval '1 second' WHERE id=$1",
    [(await expiring.json()).uploadId],
  );
  await expect(row(page, "Subida caducada")).toContainText("Upload expired");
  await expect(
    row(page, "Subida caducada").getByRole("button", {
      name: /Resume upload/,
    }),
  ).toBeDisabled();
  await row(page, "Subida caducada")
    .getByRole("button", { name: /Delete track/ })
    .click();
  await row(page, "Subida caducada")
    .getByRole("button", { name: "Delete track", exact: true })
    .click();
  await expect(row(page, "Subida caducada")).toHaveCount(0);
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
      .status,
  ).toBe("ready");
});

test("restores track controls after polling removes a resumed upload with a delayed cancellation response", async ({
  page,
}) => {
  page.setDefaultTimeout(10000);
  const id = await seed();
  await open(page, id);
  const response = await page.request.post(`/v1/assets/${id}/text-uploads`, {
    headers: {
      Origin: "http://127.0.0.1:5178",
      "X-Environment-ID": env,
      "X-CSRF-Token": csrfFor(session),
      "Idempotency-Key": randomUUID(),
    },
    data: {
      filename: "es.srt",
      sizeBytes: srt.length,
      contentType: "application/x-subrip",
      fingerprint: createHash("sha256").update(srt).digest("hex"),
      text_type: "subtitles",
      language_code: "es",
      name: "Cancelación reanudada",
    },
  });
  expect(response.status()).toBe(201);
  const other = await page.request.post(`/v1/assets/${id}/text-uploads`, {
    headers: {
      Origin: "http://127.0.0.1:5178",
      "X-Environment-ID": env,
      "X-CSRF-Token": csrfFor(session),
      "Idempotency-Key": randomUUID(),
    },
    data: {
      filename: "es.srt",
      sizeBytes: srt.length,
      contentType: "application/x-subrip",
      fingerprint: createHash("sha256").update(srt).digest("hex"),
      text_type: "subtitles",
      language_code: "es",
      name: "Otra pista pending",
    },
  });
  expect(other.status()).toBe(201);
  await row(page, "Cancelación reanudada")
    .getByRole("button", { name: /Resume upload/ })
    .click();
  const resume = page.getByRole("form", {
    name: "Resume text track",
    exact: true,
  });
  await resume
    .getByLabel("Text file", { exact: true })
    .setInputFiles(sourceFile());
  let releaseSign = () => {},
    releaseDelete = () => {},
    enteredSign!: () => void,
    enteredDelete!: () => void;
  const signing = new Promise<void>((r) => (enteredSign = r)),
    deleting = new Promise<void>((r) => (enteredDelete = r)),
    signGate = new Promise<void>((r) => (releaseSign = r)),
    deleteGate = new Promise<void>((r) => (releaseDelete = r));
  await page.route("**/v1/uploads/*/sign", async (r) => {
    if (r.request().postDataJSON().method === "PUT") {
      const signed = await r.fetch();
      enteredSign();
      await signGate;
      await r.fulfill({ response: signed }).catch(() => {});
    } else await r.continue();
  });
  await page.route("**/v1/uploads/*", async (r) => {
    if (r.request().method() === "DELETE") {
      const deleted = await r.fetch();
      expect(deleted.status()).toBe(202);
      enteredDelete();
      await deleteGate;
      await r.fulfill({ response: deleted }).catch(() => {});
    } else await r.continue();
  });
  try {
    await resume
      .getByRole("button", { name: "Resume track", exact: true })
      .click();
    await signing;
    await resume
      .getByRole("button", { name: "Cancel text upload", exact: true })
      .click();
    await deleting;
    await expect(row(page, "Cancelación reanudada")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Add track", exact: true }),
    ).toBeVisible();
    await expect(
      row(page, "Otra pista pending").getByRole("button", {
        name: /Resume upload/,
      }),
    ).toBeVisible();
    await expect(
      row(page, "Otra pista pending").getByRole("button", {
        name: /Delete track/,
      }),
    ).toBeVisible();
    await expect(resume).toHaveCount(0);
  } finally {
    releaseSign();
    releaseDelete();
    await page.unrouteAll({ behavior: "wait" });
  }
});
