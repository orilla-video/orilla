import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Mux from "@mux/ts";
import type { JobWithMetadata } from "pg-boss";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  deletePrefix,
  s3Cleanup,
} from "../packages/core/infrastructure/storage.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
import { processEncoding, processCleanup } from "../apps/worker/src/index.js";
import { encodeLegacyMP4 } from "../packages/media/processing/legacy-mp4.js";
const faults = vi.hoisted(() => ({ terminalEvent: false }));
vi.mock("../packages/core/assets/legacy-mp4.js", async (original) => {
  const actual =
    await original<typeof import("../packages/core/assets/legacy-mp4.js")>();
  return {
    ...actual,
    legacyMP4Event: async (
      ...args: Parameters<typeof actual.legacyMP4Event>
    ) => {
      if (faults.terminalEvent && /\.(ready|errored)$/.test(args[2]))
        throw Error("Terminal event transaction fault");
      return actual.legacyMP4Event(...args);
    },
  };
});
const tenants = [randomUUID(), randomUUID()],
  tokens = tenants.map(() => ({
    id: randomUUID(),
    secret: randomBytes(24).toString("hex"),
  })),
  ids: string[] = [];
const app = await buildApp();
let sdk: Mux, foreign: Mux, dir: string;
const fixtures: Record<string, Buffer> = {};
const job = (assetId: string, generation = 1) =>
  ({
    data: { assetId, generation },
    retryCount: 0,
    retryLimit: 2,
  }) as JobWithMetadata<{ assetId: string; generation: number }>;
beforeAll(async () => {
  for (const [i, tenant] of tenants.entries()) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Legacy MP4 test",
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
  const baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  [sdk, foreign] = tokens.map(
    (t) =>
      new Mux({ baseURL, tokenId: t.id, tokenSecret: t.secret, maxRetries: 0 }),
  );
  dir = await mkdtemp(join(tmpdir(), "legacy-mp4-"));
  for (const kind of ["video", "silent", "audio"]) {
    const file = join(dir, kind + (kind === "audio" ? ".mp3" : ".mp4"));
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      ...(kind === "audio"
        ? []
        : ["-f", "lavfi", "-i", "testsrc2=size=960x540:rate=24"]),
      ...(kind === "silent"
        ? []
        : ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100"]),
      "-t",
      "0.6",
      ...(kind === "audio" ? [] : ["-c:v", "libx264", "-threads", "1"]),
      ...(kind === "silent"
        ? ["-an"]
        : ["-c:a", kind === "audio" ? "libmp3lame" : "aac"]),
      file,
    ]);
    fixtures[kind] = await readFile(file);
  }
});
afterAll(async () => {
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  for (const t of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${t} WHERE asset_id=ANY($1::uuid[])`, [ids]);
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
  await app.close();
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
async function create(mode: string | undefined, kind = "video") {
  const upload = await sdk.video.uploads.create({
    cors_origin: "*",
    new_asset_settings: {
      ...(mode ? { mp4_support: mode as "standard" } : {}),
      playback_policies: ["public"],
    },
  });
  const url = new URL(upload.url!);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: url.pathname + url.search,
        headers: { "content-type": "application/octet-stream" },
        payload: fixtures[kind],
      })
    ).statusCode,
  ).toBe(200);
  const session = await sdk.video.uploads.retrieve(upload.id!);
  ids.push(session.asset_id!);
  return sdk.video.assets.retrieve(session.asset_id!);
}
async function render(id: string) {
  const { processLegacyMP4 } = await import(
    "../apps/worker/src/jobs/legacy-mp4.js"
  );
  const row = (
    await pool.query(
      "SELECT generation FROM legacy_mp4_exports WHERE asset_id=$1",
      [id],
    )
  ).rows[0];
  await processLegacyMP4(job(id, row.generation));
  return sdk.video.assets.retrieve(id);
}
async function events(id: string, type: string) {
  return (
    await pool.query(
      "SELECT payload FROM webhook_events WHERE tenant_id=$1 AND type=$2 AND payload->'object'->>'id'=$3",
      [tenants[0], type, id],
    )
  ).rows;
}
it("creates standard legacy files with aggregate lifecycle and playable authorized download bytes", async () => {
  const asset = await create("standard");
  expect(asset).toMatchObject({
    mp4_support: "standard",
    static_renditions: { status: "preparing" },
  });
  await processEncoding(job(asset.id));
  expect(
    (await sdk.video.assets.retrieve(asset.id)).static_renditions?.status,
  ).toBe("preparing");
  const ready = await render(asset.id),
    files = ready.static_renditions!.files!;
  expect(ready.static_renditions!.status).toBe("ready");
  expect(files.map((f) => f.name).sort()).toEqual([
    "high.mp4",
    "low.mp4",
    "medium.mp4",
  ]);
  for (const file of files) {
    expect(file).not.toHaveProperty("id");
    expect(file).not.toHaveProperty("status");
    expect(file).not.toHaveProperty("resolution");
    const url = `/stream/${ready.playback_ids![0].id}/${file.name}`,
      response = await app.inject(url);
    expect(response.statusCode).toBe(200);
    expect((await app.inject({ method: "HEAD", url })).statusCode).toBe(200);
    expect(
      (await app.inject({ url, headers: { range: "bytes=0-15" } })).rawPayload,
    ).toEqual(response.rawPayload.subarray(0, 16));
    const path = join(dir, file.name!);
    await writeFile(path, response.rawPayload);
    const probe = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        path,
      ]),
    );
    expect(probe.streams[0].codec_name).toBe("h264");
    expect(probe.streams[0].width).toBeLessThanOrEqual(960);
  }
  expect(
    await events(asset.id, "video.asset.static_renditions.preparing"),
  ).toHaveLength(1);
  expect(
    await events(asset.id, "video.asset.static_renditions.ready"),
  ).toHaveLength(1);
  await render(asset.id);
  expect(
    await events(asset.id, "video.asset.static_renditions.ready"),
  ).toHaveLength(1);
  const disabled = await sdk.video.assets.updateMP4Support(asset.id, {
    mp4_support: "none",
  });
  expect(disabled.static_renditions?.status).toBe("disabled");
  expect(
    (await app.inject(`/stream/${ready.playback_ids![0].id}/low.mp4`))
      .statusCode,
  ).toBe(404);
  expect(
    (await app.inject(`/stream/${ready.playback_ids![0].id}.m3u8`)).statusCode,
  ).toBe(200);
  expect(
    await events(asset.id, "video.asset.static_renditions.deleted"),
  ).toHaveLength(1);
}, 60000);
it.each(["capped-1080p", "audio-only", "audio-only,capped-1080p"] as const)(
  "produces actual requested video/audio filenames for %s",
  async (mode) => {
    const a = await create(mode);
    await processEncoding(job(a.id));
    const r = await render(a.id);
    expect(r.static_renditions?.status).toBe("ready");
    expect(r.static_renditions!.files!.map((f) => f.name).sort()).toEqual(
      mode === "capped-1080p"
        ? ["capped-1080p.mp4"]
        : mode === "audio-only"
          ? ["audio.m4a"]
          : ["audio.m4a", "capped-1080p.mp4"],
    );
  },
);
it.each([
  "standard",
  "capped-1080p",
  "audio-only",
  "audio-only,capped-1080p",
] as const)("audio-only input produces M4A for %s", async (mode) => {
  const a = await create(mode, "audio");
  await processEncoding(job(a.id));
  const r = await render(a.id);
  expect(r.static_renditions?.status).toBe("ready");
  expect(r.static_renditions!.files!.map((f) => f.name)).toEqual(["audio.m4a"]);
});
it("silent video errors in audio-only mode but combined mode publishes only video", async () => {
  const a = await create("audio-only", "silent");
  await processEncoding(job(a.id));
  expect((await render(a.id)).static_renditions?.status).toBe("errored");
  expect((await sdk.video.assets.retrieve(a.id)).status).toBe("ready");
  expect(
    await events(a.id, "video.asset.static_renditions.errored"),
  ).toHaveLength(1);
  await sdk.video.assets.updateMP4Support(a.id, { mp4_support: "none" });
  await sdk.video.assets.updateMP4Support(a.id, {
    mp4_support: "audio-only,capped-1080p",
  });
  expect(
    (await render(a.id)).static_renditions!.files!.map((f) => f.name),
  ).toEqual(["capped-1080p.mp4"]);
});
it("modern/legacy changes serialize, standard switches require none and foreign writes remain hidden", async () => {
  const a = await create("standard");
  await expect(
    sdk.video.assets.createStaticRendition(a.id, { resolution: "highest" }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    sdk.video.assets.updateMP4Support(a.id, { mp4_support: "capped-1080p" }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    foreign.video.assets.updateMP4Support(a.id, { mp4_support: "none" }),
  ).rejects.toMatchObject({ status: 404 });
  await sdk.video.assets.updateMP4Support(a.id, { mp4_support: "none" });
  const modern = await sdk.video.assets.createStaticRendition(a.id, {
    resolution: "highest",
  });
  await expect(
    sdk.video.assets.updateMP4Support(a.id, { mp4_support: "none" }),
  ).rejects.toMatchObject({ status: 400 });
  expect(
    (await sdk.video.assets.retrieve(a.id)).static_renditions!.files!.map(
      (f) => f.id,
    ),
  ).toContain(modern.id);
  await expect(
    sdk.video.uploads.create({
      cors_origin: "*",
      new_asset_settings: {
        mp4_support: "none",
        static_renditions: [{ resolution: "highest" }],
      },
    }),
  ).rejects.toMatchObject({ status: 400 });
});
it("update after ready is idempotent and concurrent modern/legacy creates permit only one owner", async () => {
  const a = await create(undefined);
  await processEncoding(job(a.id));
  const r = await Promise.allSettled([
    sdk.video.assets.updateMP4Support(a.id, { mp4_support: "capped-1080p" }),
    sdk.video.assets.createStaticRendition(a.id, { resolution: "highest" }),
  ]);
  expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  const b = await create(undefined);
  await processEncoding(job(b.id));
  await Promise.all([
    sdk.video.assets.updateMP4Support(b.id, { mp4_support: "capped-1080p" }),
    sdk.video.assets.updateMP4Support(b.id, { mp4_support: "capped-1080p" }),
  ]);
  expect(
    await events(b.id, "video.asset.static_renditions.preparing"),
  ).toHaveLength(1);
  expect((await render(b.id)).static_renditions?.status).toBe("ready");
  await sdk.video.assets.delete(b.id);
  await processCleanup(job(b.id, 2));
  expect(
    (
      await pool.query(
        "SELECT status FROM legacy_mp4_exports WHERE asset_id=$1",
        [b.id],
      )
    ).rows[0].status,
  ).toBe("disabled");
});

it("clip creation preserves its legacy option and does not affect source files", async () => {
  const parent = await create(undefined);
  await processEncoding(job(parent.id));
  const child = await sdk.video.assets.create({
    inputs: [
      { url: `mux://assets/${parent.id}`, start_time: 0, end_time: 0.5 },
    ],
    mp4_support: "capped-1080p",
  });
  ids.push(child.id);
  expect(child.static_renditions?.status).toBe("preparing");
  await processEncoding(job(child.id));
  expect(
    (await render(child.id)).static_renditions!.files!.map((f) => f.name),
  ).toEqual(["capped-1080p.mp4"]);
  expect(
    (await sdk.video.assets.retrieve(parent.id)).static_renditions,
  ).toBeUndefined();
});
it("disable and reconfigure fence an active encoder and abandoned late uploads are swept", async () => {
  const a = await create("capped-1080p");
  await processEncoding(job(a.id));
  const { processLegacyMP4, processLegacyMP4Cleanup } = await import(
    "../apps/worker/src/jobs/legacy-mp4.js"
  );
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => {
      release = r;
    }),
    started = new Promise<void>((r) => {
      entered = r;
    });
  const old = processLegacyMP4(job(a.id), async (...args) => {
    entered();
    await gate;
    return encodeLegacyMP4(...args);
  });
  await started;
  const attempt = (
    await pool.query(
      "SELECT output_prefix FROM legacy_mp4_attempts WHERE asset_id=$1",
      [a.id],
    )
  ).rows[0];
  try {
    await sdk.video.assets.updateMP4Support(a.id, { mp4_support: "none" });
    await sdk.video.assets.updateMP4Support(a.id, {
      mp4_support: "audio-only",
    });
    await expect(processLegacyMP4Cleanup(job(a.id, 1))).rejects.toThrow(
      "cancellation",
    );
  } finally {
    release();
    await old;
  }
  expect(
    await events(a.id, "video.asset.static_renditions.ready"),
  ).toHaveLength(0);
  expect(
    (await render(a.id)).static_renditions!.files!.map((f) => f.name),
  ).toEqual(["audio.m4a"]);
  const { uploadFile, s3 } = await import(
      "../packages/core/infrastructure/storage.js"
    ),
    { HeadObjectCommand } = await import("@aws-sdk/client-s3");
  const late = join(dir, "late.mp4");
  await writeFile(late, fixtures.video);
  await uploadFile(attempt.output_prefix + "/late.mp4", late);
  await pool.query(
    "UPDATE legacy_mp4_attempts SET next_cleanup_at=now() WHERE asset_id=$1",
    [a.id],
  );
  const { reconcileLegacyMP4 } = await import(
    "../apps/api/src/modules/renditions/legacy-mp4-outbox.js"
  );
  await reconcileLegacyMP4();
  await expect(
    s3.send(
      new HeadObjectCommand({
        Bucket: config.bucket,
        Key: attempt.output_prefix + "/late.mp4",
      }),
    ),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
});
it("terminal publication rollback is recovered without a live lease or duplicate preparation", async () => {
  const a = await create("capped-1080p");
  await processEncoding(job(a.id));
  await pool.query(
    "UPDATE legacy_mp4_outbox SET sent_at=now()-interval '6 minutes' WHERE asset_id=$1",
    [a.id],
  );
  const { processLegacyMP4 } = await import(
    "../apps/worker/src/jobs/legacy-mp4.js"
  );
  faults.terminalEvent = true;
  try {
    await expect(
      processLegacyMP4({ ...job(a.id), retryCount: 2 }),
    ).rejects.toThrow("Terminal event");
  } finally {
    faults.terminalEvent = false;
  }
  expect(
    (await sdk.video.assets.retrieve(a.id)).static_renditions?.status,
  ).toBe("preparing");
  const { reconcileLegacyMP4 } = await import(
    "../apps/api/src/modules/renditions/legacy-mp4-outbox.js"
  );
  await reconcileLegacyMP4();
  expect(
    (
      await pool.query(
        "SELECT sent_at FROM legacy_mp4_outbox WHERE asset_id=$1 AND kind='legacy-mp4-render'",
        [a.id],
      )
    ).rows[0].sent_at,
  ).toBeNull();
  await render(a.id);
  expect(
    await events(a.id, "video.asset.static_renditions.preparing"),
  ).toHaveLength(1);
  expect(
    await events(a.id, "video.asset.static_renditions.ready"),
  ).toHaveLength(1);
});

it("URL imports retain the legacy option and scoped writes enforce read-only credentials", async () => {
  const imported = await sdk.video.assets.create({
    inputs: [{ url: "https://example.com/video.mp4" }],
    mp4_support: "capped-1080p",
    normalize_audio: true,
    max_resolution_tier: "1440p",
  });
  ids.push(imported.id);
  expect(imported).toMatchObject({
    mp4_support: "capped-1080p",
    normalize_audio: true,
    max_resolution_tier: "1440p",
    static_renditions: { status: "preparing" },
  });
  await pool.query("UPDATE access_tokens SET scopes=$2 WHERE id=$1", [
    tokens[0].id,
    ["video:read"],
  ]);
  try {
    await expect(
      sdk.video.assets.updateMP4Support(imported.id, { mp4_support: "none" }),
    ).rejects.toMatchObject({ status: 403 });
  } finally {
    await pool.query("UPDATE access_tokens SET scopes=$2 WHERE id=$1", [
      tokens[0].id,
      ["video:read", "video:write", "system:read", "system:write"],
    ]);
  }
});
it("legacy media follows signed audiences key revocation and parent revocation", async () => {
  const a = await create("capped-1080p");
  await processEncoding(job(a.id));
  await render(a.id);
  const playback = await sdk.video.assets.createPlaybackId(a.id, {
      policy: "signed",
    }),
    key = await sdk.system.signingKeys.create();
  const { signPlaybackToken } = await import("../packages/sdk/src/index.js");
  const signing = { id: key.id!, private_key: key.private_key! },
    token = await signPlaybackToken(playback.id!, signing),
    wrong = await signPlaybackToken(playback.id!, signing, { audience: "t" }),
    url = `/stream/${playback.id}/capped-1080p.mp4`;
  expect((await app.inject(url)).statusCode).toBe(401);
  expect((await app.inject(url + "?token=" + wrong)).statusCode).toBe(401);
  expect(
    (
      await app.inject({
        url: url + "?token=" + token,
        headers: { range: "bytes=0-15" },
      })
    ).statusCode,
  ).toBe(206);
  await sdk.system.signingKeys.delete(key.id!);
  expect((await app.inject(url + "?token=" + token)).statusCode).toBe(401);
  await sdk.video.assets.deletePlaybackId(a.id, playback.id!);
  expect((await app.inject(url + "?token=" + token)).statusCode).toBe(404);
});
it("parent deletion waits for a fenced active legacy encoder then removes all media", async () => {
  const a = await create("capped-1080p");
  await processEncoding(job(a.id));
  const { processLegacyMP4 } = await import(
    "../apps/worker/src/jobs/legacy-mp4.js"
  );
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>((r) => {
      enter = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    });
  const pending = processLegacyMP4(job(a.id), async (...args) => {
    enter();
    await gate;
    return encodeLegacyMP4(...args);
  });
  await started;
  try {
    await sdk.video.assets.delete(a.id);
    await expect(processCleanup(job(a.id, 2))).rejects.toThrow(
      "Legacy MP4 cancellation",
    );
  } finally {
    release();
    await pending;
  }
  await processCleanup(job(a.id, 2));
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [a.id])).rows[0]
      .status,
  ).toBe("deleted");
  expect(
    await events(a.id, "video.asset.static_renditions.ready"),
  ).toHaveLength(0);
});

it("cleanup replay never removes the current enabled generation", async () => {
  const a = await create("capped-1080p");
  await processEncoding(job(a.id));
  await render(a.id);
  const { processLegacyMP4Cleanup } = await import(
    "../apps/worker/src/jobs/legacy-mp4.js"
  );
  await processLegacyMP4Cleanup(job(a.id, 1));
  expect(
    (await app.inject(`/stream/${a.playback_ids![0].id}/capped-1080p.mp4`))
      .statusCode,
  ).toBe(200);
});

it("a legacy HEAD admitted before disable is reauthorized after storage returns", async () => {
  const a = await create("capped-1080p");
  await processEncoding(job(a.id));
  await render(a.id);
  const { s3 } = await import("../packages/core/infrastructure/storage.js");
  const original = s3.send.bind(s3);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    });
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    if (
      (command as { constructor: { name: string }; input: { Key?: string } })
        .constructor.name === "HeadObjectCommand" &&
      (command as { input: { Key?: string } }).input.Key?.endsWith(
        "/capped-1080p.mp4",
      )
    ) {
      entered();
      await gate;
    }
    return (original as (...a: unknown[]) => unknown)(command, ...args);
  }) as typeof s3.send);
  const response = Promise.resolve(
    app.inject({
      method: "HEAD",
      url: `/stream/${a.playback_ids![0].id}/capped-1080p.mp4`,
    }),
  );
  try {
    await started;
    await sdk.video.assets.updateMP4Support(a.id, { mp4_support: "none" });
    release();
    expect((await response).statusCode).toBe(404);
  } finally {
    release();
    await response;
    spy.mockRestore();
  }
});

it("reconciliation removes retired published output after cleanup retries exhaust", async () => {
  const a = await create("capped-1080p");
  await processEncoding(job(a.id));
  await render(a.id);
  const prefix = (
    await pool.query(
      "SELECT output_prefix FROM legacy_mp4_exports WHERE asset_id=$1",
      [a.id],
    )
  ).rows[0].output_prefix;
  const { s3 } = await import("../packages/core/infrastructure/storage.js"),
    { HeadObjectCommand } = await import("@aws-sdk/client-s3");
  const { reconcileLegacyMP4 } = await import(
    "../apps/api/src/modules/renditions/legacy-mp4-outbox.js"
  );
  await pool.query(
    "UPDATE legacy_mp4_attempts SET next_cleanup_at=now() WHERE asset_id=$1",
    [a.id],
  );
  await reconcileLegacyMP4();
  expect(
    (await app.inject(`/stream/${a.playback_ids![0].id}/capped-1080p.mp4`))
      .statusCode,
  ).toBe(200);
  await sdk.video.assets.updateMP4Support(a.id, { mp4_support: "none" });
  await pool.query(
    "UPDATE legacy_mp4_outbox SET sent_at=now() WHERE asset_id=$1 AND kind='legacy-mp4-cleanup'",
    [a.id],
  );
  const original = s3Cleanup.send.bind(s3Cleanup);
  const spy = vi.spyOn(s3Cleanup, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const c = command as {
      constructor: { name: string };
      input: { Prefix?: string };
    };
    if (
      c.constructor.name === "ListObjectsV2Command" &&
      c.input.Prefix &&
      prefix.startsWith(c.input.Prefix)
    )
      throw Error("Storage unavailable on final queue retry");
    return (original as (...a: unknown[]) => unknown)(command, ...args);
  }) as typeof s3Cleanup.send);
  try {
    const { processLegacyMP4Cleanup } = await import(
      "../apps/worker/src/jobs/legacy-mp4.js"
    );
    await expect(
      processLegacyMP4Cleanup({ ...job(a.id), retryCount: 60, retryLimit: 60 }),
    ).rejects.toThrow("Storage unavailable");
  } finally {
    spy.mockRestore();
  }
  await pool.query(
    "UPDATE legacy_mp4_attempts SET next_cleanup_at=now() WHERE asset_id=$1",
    [a.id],
  );
  await reconcileLegacyMP4();
  await expect(
    s3.send(
      new HeadObjectCommand({
        Bucket: config.bucket,
        Key: prefix + "/capped-1080p.mp4",
      }),
    ),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  expect(
    (await app.inject(`/stream/${a.playback_ids![0].id}.m3u8`)).statusCode,
  ).toBe(200);
  expect(
    await events(a.id, "video.asset.static_renditions.deleted"),
  ).toHaveLength(1);
});

it("failed cleanup prefixes yield the next batch to other abandoned outputs", async () => {
  const a = await create("none"),
    blocked = new Set<string>();
  const { uploadFile, s3 } = await import(
      "../packages/core/infrastructure/storage.js"
    ),
    { HeadObjectCommand } = await import("@aws-sdk/client-s3");
  const file = join(dir, "cleanup-fixture.mp4");
  await writeFile(file, fixtures.video);
  let recoverable = "";
  for (let i = 0; i < 11; i++) {
    const token = randomUUID(),
      prefix = `assets/${a.id}/legacy-mp4/900/${token}`;
    await pool.query(
      "INSERT INTO legacy_mp4_attempts(token,asset_id,generation,output_prefix,next_cleanup_at) VALUES($1,$2,900,$3,now()-($4::int*interval '1 hour'))",
      [token, a.id, prefix, i < 10 ? 24 : 12],
    );
    await uploadFile(prefix + "/late.mp4", file);
    if (i < 10) blocked.add(prefix + "/");
    else recoverable = prefix + "/late.mp4";
  }
  const original = s3Cleanup.send.bind(s3Cleanup);
  let failures = 0;
  const spy = vi.spyOn(s3Cleanup, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const c = command as {
      constructor: { name: string };
      input: { Prefix?: string };
    };
    if (
      c.constructor.name === "ListObjectsV2Command" &&
      blocked.has(c.input.Prefix!)
    ) {
      failures++;
      throw Error("Per-prefix deletion failure");
    }
    return (original as (...a: unknown[]) => unknown)(command, ...args);
  }) as typeof s3Cleanup.send);
  try {
    const { reconcileLegacyMP4 } = await import(
      "../apps/api/src/modules/renditions/legacy-mp4-outbox.js"
    );
    await reconcileLegacyMP4();
    expect(failures).toBe(10);
    await reconcileLegacyMP4();
    await expect(
      s3.send(
        new HeadObjectCommand({ Bucket: config.bucket, Key: recoverable }),
      ),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
    expect(failures).toBe(10);
  } finally {
    spy.mockRestore();
  }
});
