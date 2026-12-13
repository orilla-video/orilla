import {
  openLibraryAsset,
  selectDetailTab,
} from "./fixtures/library-navigation.js";
import { test, expect, type Locator } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orilla, uploadFile } from "../../packages/sdk/dist/index.js";
import { pool } from "../../packages/core/infrastructure/db.js";
import { hashPassword } from "../../packages/core/identity/passwords.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import { deletePrefix } from "../../packages/core/infrastructure/storage.js";
import { config } from "../../packages/core/infrastructure/config.js";
import {
  choose,
  selected,
  closeSettings,
  submenu,
} from "./fixtures/player-controls.js";

async function frequency(video: Locator) {
  return video.evaluate(async (v: HTMLVideoElement) => {
    const w = window as unknown as {
      audioProbe?: {
        video: HTMLVideoElement;
        context: AudioContext;
        analyser: AnalyserNode;
      };
    };
    if (w.audioProbe?.video !== v) {
      await w.audioProbe?.context.close();
      const context = new AudioContext(),
        analyser = context.createAnalyser(),
        gain = context.createGain();
      analyser.fftSize = 8192;
      gain.gain.value = 0;
      context.createMediaElementSource(v).connect(analyser);
      analyser.connect(gain);
      gain.connect(context.destination);
      w.audioProbe = { video: v, context, analyser };
    }
    const { context, analyser } = w.audioProbe!;
    await context.resume();
    v.muted = false;
    v.volume = 1;
    v.loop = true;
    try {
      await v.play();
    } catch (cause) {
      // Renewing the descriptor replaces the element. Poll the next frame
      // for real samples from the current video, never from the stale one.
      if (
        cause instanceof DOMException &&
        cause.name === "AbortError" &&
        !v.isConnected
      )
        return 0;
      throw cause;
    }
    if (!v.isConnected) return 0;
    const bins = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(bins);
    let index = 1;
    for (let i = 2; i < bins.length; i++) if (bins[i] > bins[index]) index = i;
    return bins[index] > -80
      ? (index * context.sampleRate) / analyser.fftSize
      : 0;
  });
}
test("panel uploads, resumes and manages audio while retaining playback and reader isolation", async ({
  page,
  request,
  browser,
}) => {
  test.setTimeout(300000);
  page.setDefaultTimeout(15000);
  const org = randomUUID(),
    env = randomUUID(),
    admin = randomUUID(),
    viewer = randomUUID(),
    token = randomUUID(),
    secret = randomBytes(24).toString("hex");
  const email = `audio-panel-${randomUUID()}@example.test`,
    readerEmail = `audio-reader-${randomUUID()}@example.test`,
    password = "Audio panel fixture 123!";
  const dir = await mkdtemp(join(tmpdir(), "audio-panel-browser-"));
  let assetId: string | undefined;
  const sdk = new Orilla({
    baseURL: config.publicUrl,
    tokenId: token,
    tokenSecret: secret,
  });
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
    org,
    "Audio panel browser",
  ]);
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    env,
    "Audio panel browser",
  ]);
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
    [env, org, "Desarrollo"],
  );
  for (const [id, address, role] of [
    [admin, email, "admin"],
    [viewer, readerEmail, "viewer"],
  ]) {
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
      [id, address, "Operador de audio", await hashPassword(password)],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
      [org, id, role],
    );
  }
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [token, hashSecret(secret), env, ["video:read", "video:write"]],
  );
  const login = async (target: typeof page, address: string) => {
    await target.goto("/");
    await target.getByLabel("Email address", { exact: true }).fill(address);
    await target.getByLabel("Password", { exact: true }).fill(password);
    await target.getByRole("button", { name: "Sign in", exact: true }).click();
    await openLibraryAsset(target, /Video de prueba de audio/);
    await selectDetailTab(target, "Tracks and subtitles");
  };
  const audio = page.getByRole("region", { name: "Audio tracks", exact: true });
  const capture = async (name: string) => {
    await mkdir("apps/web/.impeccable/review", { recursive: true });
    await page.evaluate(() => document.fonts.ready);
    for (const [suffix, width, height] of [
      ["desktop", 1440, 900],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({
        path: `apps/web/.impeccable/review/audio-panel-${name}-${suffix}.png`,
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
    const videoPath = join(dir, "video.mp4"),
      wav = join(dir, "spanish.wav"),
      large = join(dir, "large.wav");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "20",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "1",
      "-c:a",
      "aac",
      videoPath,
    ]);
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=48000",
      "-t",
      "20",
      "-c:a",
      "pcm_s16le",
      wav,
    ]);
    const raw = await readFile(wav),
      padding = Buffer.alloc(config.partSize + 128),
      header = Buffer.alloc(8);
    header.write("JUNK");
    header.writeUInt32LE(padding.length, 4);
    const source = Buffer.concat([raw, header, padding]);
    source.writeUInt32LE(source.length - 8, 4);
    await writeFile(large, source);
    const upload = await sdk.uploads.create({
      cors_origin: config.webOrigin,
      new_asset_settings: {
        meta: { title: "Video de prueba de audio" },
        inputs: [{ language_code: "en", name: "English" }],
      },
    });
    await uploadFile(upload.url!, await readFile(videoPath));
    assetId = (await sdk.uploads.retrieve(upload.id)).asset_id!;
    await expect
      .poll(async () => (await sdk.assets.retrieve(assetId!)).status, {
        timeout: 90000,
      })
      .toBe("ready");
    await login(page, email);
    await expect(audio).toBeVisible();
    await audio.getByRole("button", { name: "Add audio", exact: true }).click();
    await audio.getByLabel("Language code").fill("es");
    await audio.getByLabel("Audio name").fill("Español");
    await audio.getByLabel("Audio file").setInputFiles(wav);
    await capture("form");
    await audio
      .getByRole("button", { name: "Upload audio", exact: true })
      .click();
    const spanish = audio.getByRole("listitem", {
      name: "Español",
      exact: true,
    });
    await expect(spanish.getByText("Ready", { exact: true })).toBeVisible({
      timeout: 60000,
    });
    const video = page.locator("video");
    await page.locator(".orilla-skin").click({ position: { x: 10, y: 10 } });
    await expect
      .poll(async () => Math.abs((await frequency(video)) - 440))
      .toBeLessThan(15);
    await choose(page, "Audio", "Español");
    await expect
      .poll(async () => Math.abs((await frequency(video)) - 880))
      .toBeLessThan(15);
    await closeSettings(page);
    // Freeze the playback URL across metadata refresh: the descriptor must still refresh the menu.
    let frozenURL: string | undefined;
    await page.route(`**/v1/assets/${assetId}/playback`, async (route) => {
      const response = await route.fetch(),
        body = await response.json();
      frozenURL ??= body.url;
      body.url = frozenURL;
      await route.fulfill({ response, json: body });
    });
    // Capture a source URL before the edit so the next refresh reuses it.
    await audio
      .getByRole("listitem", { name: "English", exact: true })
      .getByRole("button", { name: "Edit", exact: true })
      .click();
    await audio.getByLabel("Audio name").fill("Original");
    await audio
      .getByRole("button", { name: "Save audio", exact: true })
      .click();
    await expect(
      audio.getByRole("listitem", { name: "Original", exact: true }),
    ).toBeVisible();
    // The track list updates before the renewed playback descriptor is loaded.
    await submenu(page, "Audio");
    await expect(
      page.getByRole("menuitemradio", { name: "Original", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitemradio", { name: "Español", exact: true }),
    ).toHaveAttribute("aria-checked", "true");
    await closeSettings(page);
    await expect
      .poll(async () => Math.abs((await frequency(video)) - 880))
      .toBeLessThan(15);
    await spanish.getByRole("button", { name: "Edit", exact: true }).click();
    await audio.getByLabel("Audio name").fill("Español latino");
    await audio
      .getByRole("button", { name: "Save audio", exact: true })
      .click();
    await selected(page, "Audio", "Español latino");
    await expect
      .poll(async () => Math.abs((await frequency(video)) - 880))
      .toBeLessThan(15);
    await closeSettings(page);
    await audio.getByRole("button", { name: "Add audio", exact: true }).click();
    await audio.getByLabel("Public URL", { exact: true }).check();
    await audio
      .getByLabel("Audio file URL")
      .fill("https://audio.example/voice.wav");
    await audio.getByLabel("Language code").fill("fr");
    await audio.getByLabel("Audio name").fill("Français");
    let dropped = false;
    const keys: string[] = [];
    await page.route(`**/v1/assets/${assetId}/audio-tracks`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      keys.push(route.request().headers()["idempotency-key"]);
      if (!dropped) {
        dropped = true;
        expect((await route.fetch()).status()).toBe(201);
        await route.abort("failed");
      } else await route.continue();
    });
    await audio
      .getByRole("button", { name: "Create audio", exact: true })
      .click();
    await expect(audio.getByRole("alert")).toContainText("Could not confirm");
    await audio
      .getByRole("button", { name: "Create audio", exact: true })
      .click();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    await page.unroute(`**/v1/assets/${assetId}/audio-tracks`);
    await audio
      .getByRole("listitem", { name: "Français", exact: true })
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await audio
      .getByRole("button", { name: "Delete audio", exact: true })
      .click();
    await expect(
      audio.getByRole("listitem", { name: "Français", exact: true }),
    ).toHaveCount(0);
    // Close detail while creation is accepted but its reply is delayed. Reopening must discover it.
    let releaseCreate!: () => void, acceptedCreate!: () => void;
    const createGate = new Promise<void>((r) => {
        releaseCreate = r;
      }),
      accepted = new Promise<void>((r) => {
        acceptedCreate = r;
      });
    let reservationStatus: number | undefined;
    await page.route(`**/v1/assets/${assetId}/audio-uploads`, async (route) => {
      const response = await route.fetch();
      reservationStatus = response.status();
      acceptedCreate();
      await createGate;
      await route.fulfill({ response }).catch(() => {});
    });
    await audio.getByRole("button", { name: "Add audio", exact: true }).click();
    await audio.getByLabel("Language code").fill("pt");
    await audio.getByLabel("Audio name").fill("Pending");
    await audio.getByLabel("Audio file").setInputFiles(wav);
    await audio
      .getByRole("button", { name: "Upload audio", exact: true })
      .click();
    await accepted;
    try {
      const close = page.getByRole("button", {
        name: "Close details",
        exact: true,
      });
      await close.press("Enter");
      // Do not deliver the response until the form has actually unmounted.
      await expect(
        page.getByRole("region", { name: "Video list", exact: true }),
      ).toBeVisible();
      await expect(page.locator("h1#detail-title")).toHaveCount(0);
    } finally {
      releaseCreate();
    }
    expect(reservationStatus).toBe(201);
    await page.unroute(`**/v1/assets/${assetId}/audio-uploads`);
    await openLibraryAsset(page, /Video de prueba de audio/);
    await selectDetailTab(page, "Tracks and subtitles");
    await audio
      .getByRole("listitem", { name: "Pending", exact: true })
      .getByRole("button", { name: "Resume upload", exact: true })
      .click();
    let holdPut!: () => void, enteredPut!: () => void;
    const putGate = new Promise<void>((r) => {
        holdPut = r;
      }),
      putEntered = new Promise<void>((r) => {
        enteredPut = r;
      });
    await page.route("**/*", async (route) => {
      const u = new URL(route.request().url());
      if (
        route.request().method() === "PUT" &&
        u.searchParams.has("partNumber")
      ) {
        enteredPut();
        await putGate;
        await route.abort("failed").catch(() => {});
      } else await route.continue();
    });
    await audio.getByLabel("Audio file").setInputFiles(wav);
    await audio
      .getByRole("button", { name: "Resume audio", exact: true })
      .click();
    await putEntered;
    let cancelledOnce = false;
    await page.route("**/v1/uploads/*", async (route) => {
      if (route.request().method() === "DELETE" && !cancelledOnce) {
        cancelledOnce = true;
        expect((await route.fetch()).status()).toBe(202);
        await route.abort("failed");
      } else await route.continue();
    });
    await audio
      .getByRole("button", { name: "Cancel audio upload", exact: true })
      .click();
    await expect(audio.getByRole("alert")).toContainText("Could not confirm");
    await expect(
      audio.getByRole("button", { name: "Retry upload", exact: true }),
    ).toHaveCount(0);
    await audio
      .getByRole("button", { name: "Retry cancellation", exact: true })
      .click();
    holdPut();
    await page.unroute("**/*");
    await expect(
      audio.getByRole("listitem", { name: "Pending", exact: true }),
    ).toHaveCount(0);
    expect((await sdk.assets.retrieve(assetId)).status).toBe("ready");
    // Pause the second real S3 part, close the detail and recover the same session after reload.
    let secondPartSeen = false;
    await page.route("**/*", async (route) => {
      const u = new URL(route.request().url());
      if (
        route.request().method() === "PUT" &&
        u.searchParams.get("partNumber") === "2"
      ) {
        secondPartSeen = true;
        await route.abort("failed");
      } else await route.continue();
    });
    await audio.getByRole("button", { name: "Add audio", exact: true }).click();
    await audio.getByLabel("Language code").fill("es");
    await audio.getByLabel("Audio name").fill("Comentario");
    await audio.getByLabel("Audio file").setInputFiles(large);
    await audio
      .getByRole("button", { name: "Upload audio", exact: true })
      .click();
    await expect.poll(() => secondPartSeen).toBe(true);
    await page.reload();
    await expect(page.locator("h1#detail-title")).toHaveText(
      "Video de prueba de audio",
    );
    await selectDetailTab(page, "Tracks and subtitles");
    await page.unroute("**/*");
    await audio
      .getByRole("listitem", { name: "Comentario", exact: true })
      .getByRole("button", { name: "Resume upload", exact: true })
      .click();
    await audio.getByLabel("Audio file").setInputFiles(wav);
    await audio
      .getByRole("button", { name: "Resume audio", exact: true })
      .click();
    await expect(audio.getByRole("alert")).toContainText("does not match");
    await audio.getByLabel("Audio file").setInputFiles(large);
    let resentFirst = false;
    page.on("request", (req) => {
      if (
        req.method() === "PUT" &&
        new URL(req.url()).searchParams.get("partNumber") === "1"
      )
        resentFirst = true;
    });
    await audio
      .getByRole("button", { name: "Resume audio", exact: true })
      .click();
    await expect(
      audio
        .getByRole("listitem", { name: "Comentario", exact: true })
        .getByText("Ready", { exact: true }),
    ).toBeVisible({ timeout: 60000 });
    expect(resentFirst).toBe(false);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM assets WHERE tenant_id=$1",
          [env],
        )
      ).rows[0].n,
    ).toBe(1);
    await capture("ready");
    const readerContext = await browser.newContext({
        baseURL: "http://127.0.0.1:5178",
      }),
      reader = await readerContext.newPage();
    try {
      await login(reader, readerEmail);
      const region = reader.getByRole("region", {
        name: "Audio tracks",
        exact: true,
      });
      await expect(
        region.getByRole("listitem", { name: "Español latino", exact: true }),
      ).toBeVisible();
      await expect(
        region.getByRole("button", {
          name: /Add audio|Edit|Delete|Resume|Reanudar/,
        }),
      ).toHaveCount(0);
    } finally {
      await readerContext.close();
    }
    await audio
      .getByRole("listitem", { name: "Español latino", exact: true })
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await audio
      .getByRole("button", { name: "Delete audio", exact: true })
      .click();
    await expect(
      audio.getByRole("listitem", { name: "Español latino", exact: true }),
    ).toHaveCount(0);
    expect((await sdk.assets.retrieve(assetId)).status).toBe("ready");
  } finally {
    if (assetId) {
      await sdk.assets.delete(assetId).catch(() => {});
      await expect
        .poll(
          async () =>
            (
              await pool.query("SELECT status FROM assets WHERE id=$1", [
                assetId,
              ])
            ).rows[0]?.status,
          { timeout: 60000 },
        )
        .toBe("deleted");
      await deletePrefix(`assets/${assetId}/`);
      for (const table of ["job_outbox", "asset_events"])
        await pool.query(`DELETE FROM ${table} WHERE asset_id=$1`, [assetId]);
      await pool.query("DELETE FROM uploads WHERE asset_id=$1", [assetId]);
      await pool.query("DELETE FROM assets WHERE id=$1", [assetId]);
    }
    await pool.query("DELETE FROM tenants WHERE id=$1", [env]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=ANY($1::uuid[])", [
      [admin, viewer],
    ]);
    await rm(dir, { recursive: true, force: true });
  }
});
