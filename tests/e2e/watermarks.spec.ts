import { test, expect, type Page } from "@playwright/test";
import { Pool } from "pg";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
const database = "watermark_browser_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL,
  tenant = randomUUID(),
  secret = randomUUID();
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../../apps/api/src/app.js").buildApp>>,
  created = false;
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
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Watermark browser')",
    [tenant],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(secret).digest("hex"),
    tenant,
  ]);
  app = await (await import("../../apps/api/src/app.js")).buildApp();
  await app.listen({ host: "127.0.0.1", port: 4321 });
});
test.afterAll(async () => {
  try {
    await app?.close();
    if (pool) {
      const { s3, deletePrefix } = await import(
          "../../packages/core/infrastructure/storage.js"
        ),
        { config } = await import(
          "../../packages/core/infrastructure/config.js"
        ),
        { AbortMultipartUploadCommand } = await import("@aws-sdk/client-s3");
      for (const u of (await pool.query("SELECT object_key,s3_id FROM uploads"))
        .rows)
        if (u.s3_id)
          await s3
            .send(
              new AbortMultipartUploadCommand({
                Bucket: config.bucket,
                Key: u.object_key,
                UploadId: u.s3_id,
              }),
            )
            .catch(() => {});
      for (const a of (await pool.query("SELECT id FROM assets")).rows)
        await deletePrefix(`assets/${a.id}/`);
      await pool.end();
    }
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
async function login(page: Page) {
  page.setDefaultTimeout(7000);
  await page.goto("/");
  await page
    .getByRole("button", { name: "Sign in with an API key", exact: true })
    .click();
  await page.getByLabel("API key", { exact: true }).fill(secret);
  await page.getByRole("button", { name: "Open library", exact: true }).click();
}
const form = (page: Page) =>
  page.getByRole("region", { name: "Watermarks", exact: true }).last();
async function add(
  page: Page,
  url = "https://images.example.test/logo.png?private=browser",
) {
  await form(page)
    .getByRole("button", { name: "Add watermark", exact: true })
    .click();
  await form(page).getByLabel("Image URL 1", { exact: true }).fill(url);
}
async function capture(page: Page, state: string) {
  if (process.env.CAPTURE_WATERMARKS !== "1") return;
  for (const [size, width] of [
    ["desktop", 1440],
    ["mobile", 390],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      scrollTo(0, 0);
    });
    const path = `apps/web/.impeccable/review/watermarks-${state}-${size}`;
    await mkdir("apps/web/.impeccable/review", { recursive: true });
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
test("adds a watermark to URL import, preserves drafts after error and stores only private input metadata", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("button", { name: "Import URL", exact: true }).click();
  await add(page);
  await form(page).getByText("Size and position", { exact: true }).click();
  await form(page).getByLabel("Width 1", { exact: true }).fill("30%");
  await form(page).getByLabel("Opacity 1", { exact: true }).fill("75%");
  await page
    .getByLabel("File URL", { exact: true })
    .fill("http://127.0.0.1/private.mp4");
  await capture(page, "import");
  await page.getByRole("button", { name: "Import video", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(
    form(page).getByLabel("Image URL 1", { exact: true }),
  ).toHaveValue(/private=browser/);
  await page
    .getByLabel("File URL", { exact: true })
    .fill("https://videos.example.test/source.mp4");
  await page.getByRole("button", { name: "Import video", exact: true }).click();
  await expect
    .poll(async () =>
      Number(
        (
          await pool.query(
            "SELECT count(*) AS n FROM assets WHERE tenant_id=$1 AND source_url='https://videos.example.test/source.mp4'",
            [tenant],
          )
        ).rows[0].n,
      ),
    )
    .toBe(1);
  const asset = (
    await pool.query(
      "SELECT * FROM assets WHERE tenant_id=$1 AND source_url='https://videos.example.test/source.mp4'",
      [tenant],
    )
  ).rows[0];
  expect(asset.input_info[1].settings.overlay_settings).toMatchObject({
    width: "30%",
    opacity: "75%",
  });
  expect(JSON.stringify(asset.compat_settings)).not.toContain(
    "private=browser",
  );
});
test("restores fixed watermark settings from the server after an interrupted file upload without persisting URLs", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("button", { name: "Upload video", exact: true }).click();
  await add(page);
  await page.route("**/*", async (route) => {
    if (
      route.request().method() === "PUT" &&
      route.request().url().includes("uploadId=")
    )
      return route.abort("failed");
    return route.continue();
  });
  await page.locator(".file-picker input").setInputFiles({
    name: "marked.mp4",
    mimeType: "video/mp4",
    buffer: Buffer.alloc(1024, 7),
  });
  await expect
    .poll(async () =>
      Number(
        (
          await pool.query(
            "SELECT count(*) AS n FROM uploads WHERE tenant_id=$1",
            [tenant],
          )
        ).rows[0].n,
      ),
    )
    .toBe(1);
  await expect(
    form(page).getByRole("button", {
      name: "Add watermark",
      exact: true,
    }),
  ).toBeDisabled();
  expect(
    await page.evaluate(() => JSON.stringify({ ...localStorage })),
  ).not.toContain("private=browser");
  await page.reload();
  await login(page);
  await page.getByRole("button", { name: "Upload video", exact: true }).click();
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(
    form(page).getByLabel("Image URL 1", { exact: true }),
  ).toHaveValue(/private=browser/);
  await expect(
    form(page).getByLabel("Image URL 1", { exact: true }),
  ).toBeDisabled();
  expect(
    await page.evaluate(() => JSON.stringify({ ...localStorage })),
  ).not.toContain("private=browser");
  await form(page).getByText("Size and position", { exact: true }).click();
  await capture(page, "resume");
});
test("limits optional marks and rejects an unfinished image URL before reserving a file", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("button", { name: "Upload video", exact: true }).click();
  for (let n = 0; n < 5; n++)
    await form(page)
      .getByRole("button", { name: "Add watermark", exact: true })
      .click();
  await expect(
    form(page).getByRole("button", {
      name: "Add watermark",
      exact: true,
    }),
  ).toBeDisabled();
  for (let n = 5; n > 1; n--)
    await form(page)
      .getByRole("button", { name: `Remove watermark ${n}`, exact: true })
      .click();
  const before = Number(
    (await pool.query("SELECT count(*) AS n FROM uploads")).rows[0].n,
  );
  await page.locator(".file-picker input").setInputFiles({
    name: "empty-mark.mp4",
    mimeType: "video/mp4",
    buffer: Buffer.alloc(100, 7),
  });
  await expect(page.getByRole("alert")).toContainText("image");
  expect(
    Number((await pool.query("SELECT count(*) AS n FROM uploads")).rows[0].n),
  ).toBe(before);
});

test("recovers a lost reservation response with the same file and immutable request identity", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("button", { name: "Upload video", exact: true }).click();
  await add(page);
  const keys: string[] = [];
  let requests = 0;
  await page.route("**/v1/uploads", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    requests++;
    keys.push(route.request().headers()["idempotency-key"]);
    const response = await route.fetch();
    if (requests === 1) return route.abort("failed");
    return route.fulfill({ response });
  });
  const select = () =>
    page.locator(".file-picker input").evaluate((input) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File([new Uint8Array(1024).fill(8)], "ack.mp4", {
          type: "video/mp4",
          lastModified: 42,
        }),
      );
      (input as HTMLInputElement).files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  await select();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.locator(".file-picker input")).toBeEnabled();
  await select();
  await expect.poll(() => requests).toBe(2);
  await expect
    .poll(async () =>
      Number(
        (
          await pool.query(
            "SELECT count(*) AS n FROM assets WHERE tenant_id=$1 AND filename='ack.mp4'",
            [tenant],
          )
        ).rows[0].n,
      ),
    )
    .toBe(1);
  expect(keys[0]).toBe(keys[1]);
});
test("reader accounts cannot open watermark creation controls", async ({
  page,
}) => {
  const user = randomUUID(),
    org = randomUUID(),
    session = randomBytes(32).toString("base64url"),
    digest = (v: string) => createHash("sha256").update(v).digest("hex");
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Reader','unused fixture')",
    [user, user + "@watermark.example.test"],
  );
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Reader org')",
    [org],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
    [org, user],
  );
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Principal') ON CONFLICT(id) DO UPDATE SET organization_id=EXCLUDED.organization_id",
    [tenant, org],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,'fixture',now()+interval '1 hour')",
    [digest(session), user],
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
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Sign out", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Upload video", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Import URL", exact: true }),
  ).toHaveCount(0);
  await expect(form(page)).toHaveCount(0);
});
