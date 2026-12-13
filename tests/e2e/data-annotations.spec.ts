import { selectAnalyticsView } from "./fixtures/analytics-navigation.js";
import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
test.use({ timezoneId: "America/Santo_Domingo" });

test("operators manage literal dated notes, recover writes and conflicts, and preserve reader/environment isolation", async ({
  page,
}) => {
  page.setDefaultTimeout(8000);
  const org = randomUUID(),
    env = randomUUID(),
    empty = randomUUID(),
    user = randomUUID(),
    email = user + "@annotations.example.test",
    password = "Annotation browser fixture123!";
  const note = "Versión 🎥\n<script>window.annotationXss=true</script>",
    day = new Date().toISOString().slice(0, 10),
    tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  let releaseLoad = () => {},
    releasePost = () => {},
    releaseOld = () => {};
  const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    }),
    postGate = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
  const capture = async (state: string) => {
    if (process.env.CAPTURE_DATA_ANNOTATIONS_UI !== "1") return;
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    for (const [device, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.scrollTo(0, 0);
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      await page.screenshot({
        path: `apps/web/.impeccable/review/data-annotations-${state}-${device}.png`,
        fullPage: true,
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const login = async () => {
    await page.goto("/");
    await page.getByLabel("Email address", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("link", { name: "Analytics", exact: true }).click();
    await page.getByLabel("Environment", { exact: true }).selectOption(env);
    await selectAnalyticsView(page, "Annotations");
  };
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Data annotation browser fixture')",
      [org],
    );
    for (const [id, name] of [
      [env, "Principal"],
      [empty, "Otro entorno"],
    ]) {
      await pool.query(
        "INSERT INTO tenants(id,name) VALUES($1,'Data annotation browser fixture')",
        [id],
      );
      await pool.query(
        "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
        [id, org, name],
      );
    }
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Operador',$3)",
      [user, email, await hashPassword(password)],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'member')",
      [org, user],
    );
    let first = true;
    await page.route("**/v1/data/annotations?*", async (route) => {
      if (first && route.request().method() === "GET") {
        first = false;
        await loadGate;
        await route.fulfill({
          status: 503,
          json: { message: "Synthetic unavailable" },
        });
      } else await route.continue();
    });
    await login();
    const region = page.getByRole("region", {
      name: "Environment annotations",
      exact: true,
    });
    await expect(
      region.getByText("Loading annotations…", { exact: true }),
    ).toBeVisible();
    releaseLoad();
    await expect(region.getByRole("alert")).toBeVisible();
    await region
      .getByRole("button", { name: "Retry annotations", exact: true })
      .click();
    await expect(region).toContainText("There are no annotations");
    await page.unrouteAll({ behavior: "wait" });
    await region
      .getByRole("combobox", { name: "Show annotations", exact: true })
      .selectOption("all");
    await region
      .getByRole("button", { name: "Create annotation", exact: true })
      .click();
    const form = region.getByRole("form", {
      name: "Configure annotation",
      exact: true,
    });
    await form
      .getByLabel("Date and time", { exact: true })
      .fill(day + "T01:02:03.123");
    await form.getByRole("textbox", { name: "Note", exact: true }).fill(note);
    await form
      .getByLabel("Sub-property (optional)", { exact: true })
      .fill("deploy:web");
    await capture("form");
    let lost = false;
    await page.route("**/v1/data/annotations", async (route) => {
      if (route.request().method() === "POST" && !lost) {
        lost = true;
        await route.fetch();
        await postGate;
        await route.abort("failed");
      } else await route.continue();
    });
    await form
      .getByRole("button", { name: "Save annotation", exact: true })
      .click();
    await expect(
      form.getByRole("textbox", { name: "Note", exact: true }),
    ).toBeDisabled();
    releasePost();
    await expect(form.getByRole("alert")).toBeVisible();
    await form
      .getByRole("button", { name: "Save annotation", exact: true })
      .click();
    await expect(form).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
    const stored = (
      await pool.query("SELECT * FROM data_annotations WHERE tenant_id=$1", [
        env,
      ])
    ).rows;
    expect(stored).toHaveLength(1);
    expect(stored[0].date.toISOString()).toBe(day + "T05:02:03.123Z");
    expect(stored[0].note).toBe(note);
    const id = stored[0].id;
    // A rejected date remains correctable; an accepted creation with a lost ACK
    // must retain its identity even when all editable fields change before retry.
    await region
      .getByRole("button", { name: "Create annotation", exact: true })
      .click();
    await form
      .getByLabel("Date and time", { exact: true })
      .fill("2020-01-01T01:02");
    await form
      .getByRole("textbox", { name: "Note", exact: true })
      .fill("Intento recuperable");
    await form
      .getByRole("button", { name: "Save annotation", exact: true })
      .click();
    await expect(form.getByRole("alert")).toContainText("Check");
    await expect(
      form.getByRole("textbox", { name: "Note", exact: true }),
    ).toBeEnabled();
    await form
      .getByLabel("Date and time", { exact: true })
      .fill(day + "T01:02:03.123");
    await form
      .getByLabel("Sub-property (optional)", { exact: true })
      .fill("original");
    let editedLost = false;
    await page.route("**/v1/data/annotations", async (route) => {
      if (route.request().method() === "POST" && !editedLost) {
        editedLost = true;
        await route.fetch();
        await route.abort("failed");
      } else await route.continue();
    });
    await form
      .getByRole("button", { name: "Save annotation", exact: true })
      .click();
    await expect(form.getByRole("alert")).toBeVisible();
    await form
      .getByLabel("Date and time", { exact: true })
      .fill(day + "T02:03:04.456");
    await form
      .getByRole("textbox", { name: "Note", exact: true })
      .fill("Cambios después del error");
    await form
      .getByLabel("Sub-property (optional)", { exact: true })
      .fill("edited");
    await form
      .getByRole("button", { name: "Save annotation", exact: true })
      .click();
    await expect(form).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
    const recovered = (
      await pool.query(
        "SELECT * FROM data_annotations WHERE tenant_id=$1 AND deleted_at IS NULL",
        [env],
      )
    ).rows;
    expect(recovered).toHaveLength(2);
    const changed = recovered.find(
      (item) => item.note === "Cambios después del error",
    );
    expect(changed).toBeDefined();
    expect(changed.date.toISOString()).toBe(day + "T06:03:04.456Z");
    expect(changed.sub_property_id).toBe("edited");
    expect(changed.version).toBe(2);
    const recoveredRow = region
      .getByRole("row")
      .filter({ hasText: "Cambios después del error" });
    await recoveredRow
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await region
      .getByRole("button", { name: "Confirm deletion", exact: true })
      .click();
    await expect(recoveredRow).toHaveCount(0);
    const table = region.getByRole("table", {
      name: "Environment annotations",
      exact: true,
    });
    let row = table
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name: /Versión 🎥/ }) });
    await expect(row).toContainText(
      "<script>window.annotationXss=true</script>",
    );
    expect(await page.evaluate(() => "annotationXss" in window)).toBe(false);
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await form
      .getByRole("textbox", { name: "Note", exact: true })
      .fill("Mi borrador");
    await pool.query(
      "UPDATE data_annotations SET version=version+1,note='Cambio desde API' WHERE id=$1",
      [id],
    );
    await form
      .getByRole("button", { name: "Save annotation", exact: true })
      .click();
    await expect(form.getByRole("alert")).toContainText(
      "This annotation changed",
    );
    await expect(
      form.getByRole("textbox", { name: "Note", exact: true }),
    ).toHaveValue("Mi borrador");
    await form
      .getByRole("button", { name: "Reload annotation", exact: true })
      .click();
    await expect(
      form.getByRole("textbox", { name: "Note", exact: true }),
    ).toHaveValue("Cambio desde API");
    await form
      .getByRole("textbox", { name: "Note", exact: true })
      .fill("Corrección final");
    await form
      .getByRole("button", { name: "Save annotation", exact: true })
      .click();
    await expect(form).toHaveCount(0);
    expect(
      (
        await pool.query("SELECT date FROM data_annotations WHERE id=$1", [id])
      ).rows[0].date.toISOString(),
    ).toBe(day + "T05:02:03.123Z");
    await region
      .getByRole("combobox", { name: "Show annotations", exact: true })
      .selectOption("selected");
    await region
      .getByRole("button", { name: "Create annotation", exact: true })
      .click();
    await form
      .getByLabel("Date and time", { exact: true })
      .fill(tomorrow + "T01:02");
    await form
      .getByRole("textbox", { name: "Note", exact: true })
      .fill("Próxima versión");
    await form
      .getByRole("button", { name: "Save annotation", exact: true })
      .click();
    await expect(form).toHaveCount(0);
    await region
      .getByRole("button", { name: "View all annotations", exact: true })
      .click();
    await expect(table).toContainText("Próxima versión");
    await capture("list");
    const future = table.getByRole("row").filter({
      has: page.getByRole("cell", { name: "Próxima versión", exact: true }),
    });
    const deleteFuture = future.getByRole("button", {
      name: "Delete",
      exact: true,
    });
    await deleteFuture.click();
    await region
      .getByRole("button", { name: "Cancel deletion", exact: true })
      .click();
    await expect(deleteFuture).toBeFocused();
    await page.route("**/v1/data/annotations/*?version=*", async (route) => {
      if (route.request().method() === "DELETE")
        await route.fulfill({
          status: 503,
          json: { message: "Synthetic deletion unavailable" },
        });
      else await route.continue();
    });
    await deleteFuture.click();
    await region
      .getByRole("button", { name: "Confirm deletion", exact: true })
      .click();
    await expect(region.getByRole("alert")).toContainText("Could not confirm");
    await expect(
      region.getByRole("heading", {
        name: "Environment annotations",
        exact: true,
      }),
    ).toBeFocused();
    await expect(future).toBeVisible();
    await page.unroute("**/v1/data/annotations/*?version=*");
    await deleteFuture.click();
    await region
      .getByRole("button", { name: "Confirm deletion", exact: true })
      .click();
    await expect(future).toHaveCount(0);
    await pool.query(
      "INSERT INTO data_annotations(id,tenant_id,date,note) SELECT gen_random_uuid(),$1,now()-interval '2 minutes','Pagination fixture' FROM generate_series(1,25)",
      [env],
    );
    await region
      .getByRole("button", { name: "Refresh annotations", exact: true })
      .click();
    await region
      .getByRole("button", { name: "Next annotations page", exact: true })
      .click();
    await expect(region).toContainText("Page 2");
    await pool.query(
      "DELETE FROM data_annotations WHERE tenant_id=$1 AND note='Pagination fixture'",
      [env],
    );
    await region
      .getByRole("button", { name: "Refresh annotations", exact: true })
      .click();
    await expect(
      region.getByRole("button", {
        name: "Previous annotations page",
        exact: true,
      }),
    ).toBeVisible();
    await region
      .getByRole("button", { name: "Previous annotations page", exact: true })
      .click();
    await expect(table).toContainText("Corrección final");
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await pool.query(
      "UPDATE memberships SET role='viewer' WHERE organization_id=$1 AND user_id=$2",
      [org, user],
    );
    await login();
    await region
      .getByRole("combobox", { name: "Show annotations", exact: true })
      .selectOption("all");
    await expect(table).toContainText("Corrección final");
    await expect(
      region.getByRole("button", { name: "Create annotation", exact: true }),
    ).toHaveCount(0);
    await expect(
      region.getByRole("button", { name: "Edit", exact: true }),
    ).toHaveCount(0);
    let readyOld!: () => void;
    const oldReady = new Promise<void>((resolve) => {
        readyOld = resolve;
      }),
      oldGate = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
    let old = true;
    await page.route("**/v1/data/annotations?*", async (route) => {
      if (old && route.request().headers()["x-environment-id"] === env) {
        old = false;
        const response = await route.fetch();
        readyOld();
        await oldGate;
        await route.fulfill({ response }).catch(() => {});
      } else await route.continue();
    });
    await region
      .getByRole("button", { name: "Refresh annotations", exact: true })
      .click();
    await oldReady;
    await page.getByLabel("Environment", { exact: true }).selectOption(empty);
    await selectAnalyticsView(page, "Annotations");
    await expect(region).toContainText("There are no annotations");
    releaseOld();
    await expect(region).not.toContainText("Corrección final");
  } finally {
    releaseLoad();
    releasePost();
    releaseOld();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [env, empty],
    ]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});
