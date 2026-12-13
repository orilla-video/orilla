import { selectDetailTab } from "./fixtures/library-navigation.js";
import { test, expect, type Page } from "@playwright/test";
import { Pool } from "pg";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile, mkdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const database = "clip_sharing_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL,
  tenant = randomUUID(),
  asset = randomUUID(),
  native = randomUUID(),
  secret = randomUUID();
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../../apps/api/src/app.js").buildApp>>,
  created = false,
  dir: string,
  imageTimer: ReturnType<typeof setInterval>,
  imageWork = Promise.resolve(),
  imageBusy = false;
test.beforeAll(async () => {
  const local = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  admin = new Pool({
    connectionString: previous ?? local.DATABASE_URL,
    max: 1,
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(previous ?? local.DATABASE_URL);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,'Clip sharing')", [
    tenant,
  ]);
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(secret).digest("hex"),
    tenant,
  ]);
  dir = await mkdtemp(join(tmpdir(), "clip-sharing-"));
  const { config } = await import(
      "../../packages/core/infrastructure/config.js"
    ),
    { runMediaProcess, encodeVideo } = await import(
      "../../packages/media/processing/encode.js"
    ),
    { uploadFile } = await import(
      "../../packages/core/infrastructure/storage.js"
    );
  const source = join(dir, "source.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=teal:s=160x90:r=24:d=18",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    source,
  ]);
  const out = await encodeVideo(source, join(dir, "hls"));
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files,variants,duration) VALUES($1,$2,$3,'Fragmento del taller','taller.mp4','ready',$4,4096,$5,$6,$7,$8)",
    [
      asset,
      tenant,
      native,
      `assets/${asset}/source`,
      `assets/${asset}/hls`,
      JSON.stringify(out.files),
      JSON.stringify(out.variants),
      out.duration,
    ],
  );
  for (const f of out.files)
    await uploadFile(`assets/${asset}/hls/${f}`, join(out.directory, f));
  await uploadFile(`assets/${asset}/source`, source);
  app = await (await import("../../apps/api/src/app.js")).buildApp();
  await app.listen({ host: "127.0.0.1", port: 4321 });
  imageTimer = setInterval(() => {
    if (imageBusy) return;
    imageBusy = true;
    imageWork = pool
      .query(
        "SELECT id FROM image_cache WHERE asset_id=$1 AND status='preparing' AND processing_token IS NULL",
        [asset],
      )
      .then(async (r) => {
        for (const row of r.rows)
          await (
            await import("../../apps/worker/src/jobs/images.js")
          ).processImage({
            data: { imageId: row.id },
            retryCount: 2,
            retryLimit: 2,
          } as any);
      })
      .finally(() => {
        imageBusy = false;
      });
  }, 60);
});
test.afterAll(async () => {
  try {
    clearInterval(imageTimer);
    await imageWork;
    await app?.close();
    if (pool) {
      await (
        await import("../../packages/core/infrastructure/storage.js")
      ).deletePrefix(`assets/${asset}/`);
      await pool.end();
    }
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
async function open(page: Page) {
  page.setDefaultTimeout(7000);
  await page.goto("/");
  await page
    .getByRole("button", { name: "Sign in with an API key", exact: true })
    .click();
  await page.getByLabel("API key", { exact: true }).fill(secret);
  await page.getByRole("button", { name: "Open library", exact: true }).click();
  await page.getByRole("button", { name: /Fragmento del taller/ }).click();
  await selectDetailTab(page, "Share and embed");
  await page
    .getByRole("button", { name: "Configure iframe", exact: true })
    .click();
}
const panel = (page: Page) =>
  page.getByRole("region", { name: "Share and embed", exact: true });
async function capture(page: Page, state: string) {
  if (process.env.CAPTURE_CLIP_SHARING !== "1") return;
  await mkdir("apps/web/.impeccable/review", { recursive: true });
  for (const [name, width] of [
    ["desktop", 1440],
    ["mobile", 390],
  ] as const) {
    if (
      process.env.CLIP_CAPTURE_ONLY &&
      process.env.CLIP_CAPTURE_ONLY !== state + "-" + name
    )
      continue;
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      for (
        let y = 0;
        y < document.documentElement.scrollHeight;
        y += innerHeight
      ) {
        scrollTo(0, y);
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
      }
      scrollTo(0, 0);
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      );
    });
    const path = `apps/web/.impeccable/review/clip-sharing-${state}-${name}`;
    await page.screenshot({
      path: path + ".png",
      fullPage: true,
      animations: "disabled",
    });
    const meta = await page.evaluate(() => ({
      viewportWidth: innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      scrollY,
      font: getComputedStyle(document.body).fontFamily,
    }));
    expect(meta.documentWidth).toBe(meta.viewportWidth);
    await writeFile(path + ".json", JSON.stringify(meta, null, 2) + "\n");
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}
// Catches clip drafts copying an unrestricted grant, wrong absolute seek, implicit publication or stale async output.
test("shares temporary/public instant clips, renews scoped grants and discards edited or obsolete requests", async ({
  page,
  browser,
}) => {
  await open(page);
  const p = panel(page);
  await p.getByLabel("Share a segment").check();
  await p.getByLabel("Segment start (seconds)", { exact: true }).fill("6.2");
  await p.getByLabel("Segment end (seconds)", { exact: true }).fill("11.9");
  await expect(p.getByLabel("Iframe code")).toHaveCount(0);
  await p.getByRole("button", { name: "Apply clip", exact: true }).click();
  await expect(p).toContainText("Actual segment: 6–12 s");
  const temporary = await p.getByLabel("Player link").inputValue();
  expect(temporary).toContain("native-token=");
  expect(temporary).not.toContain(secret);
  expect(
    (await pool.query("SELECT count(*)::int n FROM playback_ids")).rows[0].n,
  ).toBe(0);
  const viewer = await browser.newPage();
  try {
    await viewer.goto(temporary);
    await expect
      .poll(() =>
        viewer.locator("video").evaluate((v: HTMLVideoElement) => v.duration),
      )
      .toBeCloseTo(6, 0);
    await viewer.locator("video").evaluate(async (v: HTMLVideoElement) => {
      v.muted = true;
      await v.play();
    });
    await expect
      .poll(() =>
        viewer
          .locator("video")
          .evaluate((v: HTMLVideoElement) => v.currentTime),
      )
      .toBeGreaterThan(0.2);
  } finally {
    await viewer.close();
  }
  await p.getByLabel("Start at segment second", { exact: true }).fill("4");
  expect(
    new URL(await p.getByLabel("Player link").inputValue()).searchParams.get(
      "start-time",
    ),
  ).toBe("4");
  await p.getByRole("button", { name: "Renew temporary link" }).click();
  await expect(p.getByLabel("Player link")).toHaveValue(/native-token=/);
  await expect(
    p.getByLabel("Start at segment second", { exact: true }),
  ).toHaveValue("4");
  await capture(page, "temporary");
  await p.getByLabel("Segment end (seconds)", { exact: true }).fill("6");
  await expect(p.getByLabel("Iframe code")).toHaveCount(0);
  await expect(
    p.getByRole("button", { name: "Apply clip", exact: true }),
  ).toBeDisabled();
  await p.getByLabel("Segment end (seconds)", { exact: true }).fill("11.9");
  await page.route(
    "**/v1/assets/*/playback",
    (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ message: "Try again de nuevo." }),
      }),
    { times: 1 },
  );
  await p.getByRole("button", { name: "Apply clip", exact: true }).click();
  await expect(p.getByRole("alert")).toContainText("Try again");
  await expect(
    p.getByLabel("Segment start (seconds)", { exact: true }),
  ).toHaveValue("6.2");
  await expect(p.getByLabel("Iframe code")).toHaveCount(0);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => (release = r)),
    started = new Promise<void>((r) => (entered = r));
  await page.route(
    "**/v1/assets/*/playback",
    async (route) => {
      const response = await route.fetch();
      entered();
      await gate;
      await route.fulfill({ response }).catch(() => {});
    },
    { times: 1 },
  );
  await p.getByRole("button", { name: "Apply clip", exact: true }).click();
  await started;
  await p.getByLabel("Segment start (seconds)", { exact: true }).fill("7");
  release();
  await expect(p.getByLabel("Iframe code")).toHaveCount(0);
  await p.getByRole("button", { name: "Apply clip", exact: true }).click();
  await expect(p.getByLabel("Iframe code")).toHaveValue(/native-token=/);
  await p
    .getByRole("button", { name: "Create public link", exact: true })
    .click();
  await expect(p.getByLabel("Iframe code")).toHaveCount(0);
  await p.getByRole("button", { name: "Apply clip", exact: true }).click();
  await expect(p.getByLabel("Player link")).toHaveValue(/asset_start_time=6/);
  const publicUrl = await p.getByLabel("Player link").inputValue();
  expect(publicUrl).not.toContain("token=");
  await expect(p).toContainText("access to the full video");
  const publicViewer = await browser.newPage();
  try {
    await publicViewer.goto(publicUrl);
    await expect
      .poll(() =>
        publicViewer
          .locator("video")
          .evaluate((v: HTMLVideoElement) => v.duration),
      )
      .toBeCloseTo(6, 0);
  } finally {
    await publicViewer.close();
  }
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: () => Promise.reject(Error("denied")) },
      configurable: true,
    }),
  );
  await p.getByRole("button", { name: "Copy iframe", exact: true }).click();
  await expect(p.getByRole("alert")).toContainText("manually");
  await expect(p.getByLabel("Iframe code")).toHaveValue(/asset_start_time=6/);
  await capture(page, "public");
  await p.getByRole("button", { name: "Revoke public link" }).click();
  await expect(p.getByLabel("Link access")).toHaveValue("temporary");
  await expect(p.getByLabel("Iframe code")).toHaveCount(0);
  const u = new URL(publicUrl);
  const bounds = new URLSearchParams({
    asset_start_time: u.searchParams.get("asset_start_time")!,
    asset_end_time: u.searchParams.get("asset_end_time")!,
  });
  expect(
    (
      await page.request.get(
        "http://127.0.0.1:4321/playback/" +
          u.pathname.split("/").at(-1) +
          "?" +
          bounds,
      )
    ).status(),
  ).toBe(404);
  await p.getByLabel("Share a segment").uncheck();
  await expect(p.getByLabel("Iframe code")).toHaveValue(/native-token=/);
  expect(
    (await pool.query("SELECT count(*)::int n FROM assets")).rows[0].n,
  ).toBe(1);
});
// Catches viewer role being forced to publish or bypassing write-only sharing actions.
test("reader can share a scoped temporary fragment without publishing controls", async ({
  page,
}) => {
  const user = randomUUID(),
    org = randomUUID(),
    session = randomBytes(32).toString("base64url"),
    digest = (v: string) => createHash("sha256").update(v).digest("hex");
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Reader','fixture')",
    [user, user + "@clip.example.test"],
  );
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Clip readers')",
    [org],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
    [org, user],
  );
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Principal')",
    [tenant, org],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [
      digest(session),
      user,
      digest(
        (
          await import("../../apps/api/src/modules/identity/session.js")
        ).csrfFor(session),
      ),
    ],
  );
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
  page.setDefaultTimeout(7000);
  await page.goto("/");
  await page.getByRole("button", { name: /Fragmento del taller/ }).click();
  await selectDetailTab(page, "Share and embed");
  await page
    .getByRole("button", { name: "Configure iframe", exact: true })
    .click();
  const p = panel(page);
  await expect(
    p.getByRole("button", { name: "Create public link", exact: true }),
  ).toHaveCount(0);
  await p.getByLabel("Share a segment").check();
  await p.getByLabel("Segment start (seconds)", { exact: true }).fill("6.2");
  await p.getByLabel("Segment end (seconds)", { exact: true }).fill("11.9");
  await p.getByRole("button", { name: "Apply clip", exact: true }).click();
  await expect(p.getByLabel("Iframe code")).toHaveValue(/native-token=/);
  expect(
    (await pool.query("SELECT count(*)::int n FROM playback_ids")).rows[0].n,
  ).toBe(0);
});
