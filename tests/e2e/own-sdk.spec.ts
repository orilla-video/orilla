import { test, expect } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Orilla, signPlaybackToken } from "../../packages/sdk/dist/index.js";
import { pool } from "../../packages/core/infrastructure/db.js";
import { config } from "../../packages/core/infrastructure/config.js";
import { hashSecret } from "../../apps/api/src/modules/compatibility/auth.js";
import { runMediaProcess } from "../../packages/media/processing/encode.js";
import {
  deletePrefix,
  downloadObject,
} from "../../packages/core/infrastructure/storage.js";

test("owned packaged SDK uploads, manages and plays signed video without Mux SDK", async ({
  browser,
  request,
}) => {
  const tenants = [randomUUID(), randomUUID()],
    tokens = tenants.map(() => ({
      id: randomUUID(),
      secret: randomBytes(24).toString("hex"),
    }));
  const clients = tokens.map(
    (t) =>
      new Orilla({
        baseURL: config.publicUrl,
        tokenId: t.id,
        tokenSecret: t.secret,
      }),
  );
  const sdk = clients[0],
    dir = await mkdtemp(join(tmpdir(), "own-sdk-browser-"));
  let uploadId: string | undefined;
  try {
    for (const [i, tenant] of tenants.entries()) {
      await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
        tenant,
        "Own SDK browser",
      ]);
      await pool.query(
        "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
        [
          tokens[i].id,
          hashSecret(tokens[i].secret),
          tenant,
          ["video:read", "video:write", "system:read", "system:write"],
        ],
      );
    }
    expect((await sdk.whoami()).environment_id).toBe(tenants[0]);
    const path = join(dir, "source.mp4");
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100",
      "-t",
      "6",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "2",
      "-c:a",
      "aac",
      path,
    ]);
    const original = await readFile(path);
    const upload = await sdk.uploads.create({
      cors_origin: config.webOrigin,
      new_asset_settings: {
        meta: { title: "SDK propio" },
        normalize_audio: true,
      },
    });
    uploadId = upload.id;
    const moduleURL =
      "/@fs/" +
      fileURLToPath(
        new URL("../../packages/sdk/dist/upload.js", import.meta.url),
      );
    const uploadPage = await browser.newPage();
    try {
      await uploadPage.goto(config.webOrigin);
      await uploadPage.evaluate(
        async ({ url, bytes, moduleURL }) => {
          const { uploadFile } = await import(moduleURL);
          await uploadFile(url, new Uint8Array(bytes), { chunkSize: 262144 });
        },
        { url: upload.url!, bytes: Array.from(original), moduleURL },
      );
    } finally {
      await uploadPage.close();
    }
    const session = await sdk.uploads.retrieve(upload.id);
    expect(session.status).toBe("asset_created");
    const id = session.asset_id!;
    await expect
      .poll(async () => (await sdk.assets.retrieve(id)).status, {
        timeout: 60000,
      })
      .toBe("ready");
    expect((await sdk.assets.list()).data.map((a) => a.id)).toContain(id);
    await expect(clients[1].assets.retrieve(id)).rejects.toMatchObject({
      status: 404,
    });
    await sdk.assets.update(id, { meta: { title: "Editado con SDK propio" } });
    expect((await sdk.assets.retrieve(id)).meta?.title).toBe(
      "Editado con SDK propio",
    );
    expect((await sdk.assets.inputInfo(id))[0].file).toMatchObject({
      container_format: "mp4",
    });
    const retained = join(dir, "retained.mp4"),
      source = (
        await pool.query("SELECT source_key FROM assets WHERE id=$1", [id])
      ).rows[0].source_key;
    await downloadObject(source, retained);
    expect(await readFile(retained)).toEqual(original);
    const playback = await sdk.assets.createPlaybackId(id, "signed"),
      key = await sdk.signingKeys.create();
    expect(await sdk.signingKeys.retrieve(key.id)).not.toHaveProperty(
      "private_key",
    );
    expect((await sdk.playbackId(playback.id)).object.id).toBe(id);
    const token = await signPlaybackToken(playback.id, key, { expiresIn: 300 }),
      hls = sdk.media.hlsURL(playback.id, token);
    expect((await request.get(sdk.media.hlsURL(playback.id))).status()).toBe(
      401,
    );
    expect((await request.get(hls)).status()).toBe(200);
    const page = await browser.newPage();
    try {
      await page.goto(sdk.media.embedURL(playback.id, token));
      const video = page.locator("video");
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), {
          timeout: 20000,
        })
        .toBeGreaterThan(1);
      await video.evaluate((v: HTMLVideoElement) => {
        v.muted = true;
        return v.play();
      });
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
        .toBeGreaterThan(0.25);
    } finally {
      await page.close();
    }
    await sdk.signingKeys.delete(key.id);
    expect((await request.get(hls)).status()).toBe(401);
    await sdk.assets.deletePlaybackId(id, playback.id);
    expect((await request.get(hls)).status()).toBe(404);
    await sdk.assets.delete(id);
    await expect(sdk.assets.retrieve(id)).rejects.toMatchObject({
      status: 404,
    });
  } finally {
    if (uploadId) await sdk.uploads.cancel(uploadId).catch(() => {});
    for (const row of (
      await pool.query("SELECT id FROM assets WHERE tenant_id=$1", [tenants[0]])
    ).rows) {
      await sdk.assets.delete(row.id);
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
        `DELETE FROM ${table} WHERE asset_id IN(SELECT id FROM assets WHERE tenant_id=ANY($1::uuid[]))`,
        [tenants],
      );
    await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
      tenants,
    ]);
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
    await rm(dir, { recursive: true, force: true });
  }
});
