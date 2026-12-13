import { createHash } from "node:crypto";
import { normalizeImage } from "../packages/media/processing/images.js";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHmac } from "node:crypto";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { importPKCS8, SignJWT } from "jose";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { s3, deletePrefix } from "../packages/core/infrastructure/storage.js";
import { config } from "../packages/core/infrastructure/config.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { reconcileDirectUploads } from "../apps/api/src/modules/compatibility/uploads.js";
import {
  dispatchWebhooks,
  isPublicAddress,
  sendWebhook,
} from "../packages/core/notifications/webhooks.js";
const tenants = [randomUUID(), randomUUID()];
const tokens = [0, 1, 2].map(() => ({
  id: randomUUID(),
  secret: randomBytes(32).toString("hex"),
}));
const auth = (index = 0) => ({
  authorization:
    "Basic " +
    Buffer.from(`${tokens[index].id}:${tokens[index].secret}`).toString(
      "base64",
    ),
});
const app = await buildApp();
let sdk: Mux;
const reserved: string[] = [];
const relative = (url: string) => new URL(url).pathname + new URL(url).search;
const CHUNK = 256 * 1024;
beforeAll(async () => {
  for (const tenant of tenants)
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      tenant,
      "Compatibility test",
    ]);
  for (let i = 0; i < 3; i++)
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [
        tokens[i].id,
        hashSecret(tokens[i].secret),
        tenants[i === 1 ? 1 : 0],
        i === 2
          ? ["video:read"]
          : ["video:read", "video:write", "system:read", "system:write"],
      ],
    );
  const baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  sdk = new Mux({
    tokenId: tokens[0].id,
    tokenSecret: tokens[0].secret,
    baseURL,
    maxRetries: 0,
  });
});
afterAll(async () => {
  for (const id of reserved) await deletePrefix(`assets/${id}/`);
  await pool.query(
    "DELETE FROM direct_uploads WHERE tenant_id=ANY($1::uuid[])",
    [tenants],
  );
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(
      `DELETE FROM ${table} WHERE asset_id IN(SELECT id FROM assets WHERE tenant_id=ANY($1::uuid[]))`,
      [tenants],
    );
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
  await app.close();
  await pool.end();
});
async function create(
  settings: Record<string, unknown> = {
    playback_policies: ["public", "signed"],
  },
) {
  const response = await app.inject({
    method: "POST",
    url: "/video/v1/uploads",
    headers: auth(),
    payload: { cors_origin: config.webOrigin, new_asset_settings: settings },
  });
  expect(response.statusCode, response.body).toBe(201);
  const u = response.json().data;
  const row = await pool.query(
    "SELECT reserved_asset_id FROM direct_uploads WHERE id=$1",
    [u.id],
  );
  reserved.push(row.rows[0].reserved_asset_id);
  return u as { id: string; url: string; status: string; asset_id?: string };
}
async function put(u: { url: string }, bytes: Buffer, range?: string) {
  return app.inject({
    method: "PUT",
    url: relative(u.url),
    headers: {
      "content-type": "video/mp4",
      ...(range ? { "content-range": range } : {}),
    },
    payload: bytes,
  });
}
async function assetFor(id: string) {
  const response = await sdk.video.uploads.retrieve(id);
  expect(response.status).toBe("asset_created");
  return sdk.video.assets.retrieve(response.asset_id!);
}
it("enforces Basic credentials, product scopes, revocation, envelopes and pagination", async () => {
  expect((await app.inject("/video/v1/assets")).json()).toHaveProperty(
    "error.messages",
  );
  expect(
    (
      await app.inject({
        url: "/video/v1/assets",
        headers: { authorization: "Bearer fake" },
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (await app.inject({ url: "/video/v1/assets", headers: auth(2) }))
      .statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/video/v1/uploads",
        headers: auth(2),
        payload: { cors_origin: "*" },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (await app.inject({ url: "/system/v1/signing-keys", headers: auth(2) }))
      .statusCode,
  ).toBe(403);
  expect(
    (await app.inject({ url: "/video/v1/assets?page=0", headers: auth() }))
      .statusCode,
  ).toBe(400);
  await pool.query("UPDATE access_tokens SET revoked_at=now() WHERE id=$1", [
    tokens[2].id,
  ]);
  expect(
    (await app.inject({ url: "/video/v1/assets", headers: auth(2) }))
      .statusCode,
  ).toBe(401);
});
it("rejects unsupported media options instead of silently claiming support", async () => {
  const r = await app.inject({
    method: "POST",
    url: "/video/v1/uploads",
    headers: auth(),
    payload: {
      cors_origin: "*",
      new_asset_settings: { video_quality: "premium" },
    },
  });
  expect(r.statusCode).toBe(400);
  expect(r.json().error.type).toBe("invalid_parameters");
});
it("supports the published SDK upload contract, environment isolation and configured CORS", async () => {
  const u = await create();
  expect(u.status).toBe("waiting");
  expect(u.asset_id).toBeUndefined();
  const loaded = await sdk.video.uploads.retrieve(u.id);
  expect(loaded.url).toBe(u.url);
  expect(
    (await app.inject({ url: `/video/v1/uploads/${u.id}`, headers: auth(1) }))
      .statusCode,
  ).toBe(404);
  const allowed = await app.inject({
    method: "OPTIONS",
    url: relative(u.url),
    headers: {
      origin: config.webOrigin,
      "access-control-request-method": "PUT",
      "access-control-request-headers": "content-range,content-type",
    },
  });
  expect(allowed.statusCode).toBe(204);
  expect(allowed.headers["access-control-allow-origin"]).toBe(config.webOrigin);
  const denied = await app.inject({
    method: "PUT",
    url: relative(u.url),
    headers: { origin: "https://foreign.example", "content-type": "video/mp4" },
    payload: Buffer.from("x"),
  });
  expect(denied.statusCode).toBe(403);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: `/upload/${u.id}?token=wrong`,
        payload: "x",
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/upload/not-a-uuid",
        payload: "x",
      })
    ).statusCode,
  ).toBe(404);
});
it("durably resumes, rejects conflicting retries, completes once and streams exact source bytes", async () => {
  const u = await create({
    playback_policies: ["public"],
    passthrough: "external-123",
    meta: { title: "Range test" },
  });
  const first = Buffer.alloc(CHUNK, 17),
    last = Buffer.from("final bytes");
  const total = first.length + last.length;
  const r = await put(u, first, `bytes 0-${CHUNK - 1}/${total}`);
  expect(r.statusCode, r.body).toBe(308);
  expect(r.headers.range).toBe(`bytes=0-${CHUNK - 1}`);
  expect(
    (await put(u, first, `bytes 0-${CHUNK - 1}/${total}`)).statusCode,
  ).toBe(308);
  expect(
    (await put(u, Buffer.alloc(CHUNK, 18), `bytes 0-${CHUNK - 1}/${total}`))
      .statusCode,
  ).toBe(409);
  // New application instance has no in-memory upload state.
  const restarted = await buildApp();
  const probe = await restarted.inject({
    method: "PUT",
    url: relative(u.url),
    headers: {
      "content-range": `bytes */${total}`,
      "content-type": "application/octet-stream",
    },
    payload: Buffer.alloc(0),
  });
  await restarted.close();
  expect(probe.statusCode).toBe(308);
  expect(probe.headers.range).toBe(`bytes=0-${CHUNK - 1}`);
  const finish = () => put(u, last, `bytes ${CHUNK}-${total - 1}/${total}`);
  const results = await Promise.all([finish(), finish()]);
  expect(results.map((x) => x.statusCode)).toEqual([200, 200]);
  const asset = await assetFor(u.id);
  expect(asset.status).toBe("preparing");
  expect(asset.passthrough).toBe("external-123");
  expect(asset.playback_ids).toHaveLength(1);
  const bytes = await s3.send(
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: `assets/${asset.id}/source`,
    }),
  );
  expect(Buffer.from(await bytes.Body!.transformToByteArray())).toEqual(
    Buffer.concat([first, last]),
  );
  expect(
    Number(
      (
        await pool.query(
          "SELECT count(*) FROM job_outbox WHERE asset_id=$1 AND kind='encode'",
          [asset.id],
        )
      ).rows[0].count,
    ),
  ).toBe(1);
  expect(
    (
      await app.inject({
        url: `/video/v1/assets/${asset.id}`,
        headers: auth(1),
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: `/video/v1/uploads/${u.id}/cancel`,
        headers: auth(),
      })
    ).statusCode,
  ).toBe(403);
});
it("offers a non-redirect resumable acknowledgment for the owned browser SDK while default stays308", async () => {
  const u = await create();
  const preflight = await app.inject({
    method: "OPTIONS",
    url: relative(u.url),
    headers: {
      origin: config.webOrigin,
      "access-control-request-method": "PUT",
      "access-control-request-headers":
        "x-orilla-upload-protocol,content-range,content-type",
    },
  });
  expect(preflight.statusCode).toBe(204);
  expect(preflight.headers["access-control-allow-headers"]).toContain(
    "x-orilla-upload-protocol",
  );
  const body = Buffer.alloc(CHUNK, 7),
    result = await app.inject({
      method: "PUT",
      url: relative(u.url),
      headers: {
        origin: config.webOrigin,
        "x-orilla-upload-protocol": "range-v1",
        "content-type": "application/octet-stream",
        "content-range": `bytes 0-${CHUNK - 1}/${CHUNK * 2}`,
      },
      payload: body,
    });
  expect(result.statusCode).toBe(202);
  expect(result.headers.range).toBe(`bytes=0-${CHUNK - 1}`);
  expect(result.headers["access-control-expose-headers"]).toContain("Range");
  const standard = await app.inject({
    method: "PUT",
    url: relative(u.url),
    headers: { "content-range": `bytes */${CHUNK * 2}` },
  });
  expect(standard.statusCode).toBe(308);
  expect(standard.headers.range).toBe(result.headers.range);
});
it("accepts unknown totals and finalizes via an empty terminal probe", async () => {
  const u = await create({});
  expect(
    (await put(u, Buffer.alloc(CHUNK, 1), `bytes 0-${CHUNK - 1}/*`)).statusCode,
  ).toBe(308);
  expect((await put(u, Buffer.alloc(0), `bytes */${CHUNK}`)).statusCode).toBe(
    200,
  );
  expect((await assetFor(u.id)).playback_ids).toEqual([]);
});
it("supports a one-request upload without Content-Range and rejects malformed/gapped ranges", async () => {
  const u = await create();
  expect((await put(u, Buffer.from("x"), "bytes 2-2/3")).statusCode).toBe(409);
  expect((await put(u, Buffer.from("x"), "bytes 0-2/3")).statusCode).toBe(400);
  expect((await put(u, Buffer.alloc(1), "bytes 0-0/*")).statusCode).toBe(400);
  expect((await put(u, Buffer.from("source"))).statusCode).toBe(200);
});
it("cancellation and expiry fence late completion and clean staged objects", async () => {
  const u = await create();
  await put(u, Buffer.alloc(CHUNK), `bytes 0-${CHUNK - 1}/*`);
  const cancelled = await sdk.video.uploads.cancel(u.id);
  expect(cancelled.status).toBe("cancelled");
  expect((await put(u, Buffer.alloc(0), `bytes */${CHUNK}`)).statusCode).toBe(
    410,
  );
  const expiring = await create();
  await pool.query(
    "UPDATE direct_uploads SET expires_at=now()-interval '1 second' WHERE id=$1",
    [expiring.id],
  );
  expect((await sdk.video.uploads.retrieve(expiring.id)).status).toBe(
    "timed_out",
  );
  expect((await put(expiring, Buffer.from("late"))).statusCode).toBe(410);
  await reconcileDirectUploads();
  const rows = await pool.query(
    "SELECT asset_id,cleaned_at FROM direct_uploads WHERE id=ANY($1::uuid[])",
    [[u.id, expiring.id]],
  );
  expect(rows.rows.every((x) => !x.asset_id && x.cleaned_at)).toBe(true);
});
it("validates RS256 audience, subject, expiry and environment; revokes IDs and keys independently", async () => {
  const u = await create();
  await put(u, Buffer.from("media"));
  const asset = await assetFor(u.id);
  const prefix = `assets/${asset.id}/test-output`;
  const files = [
    "master.m3u8",
    "v/index.m3u8",
    "v/init.mp4",
    "v/seg.m4s",
    "poster.jpg",
  ];
  const bodies = [
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nv/index.m3u8\n",
    '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\nseg.m4s\n',
    "initial",
    "segment",
    "poster",
  ];
  for (let i = 0; i < files.length; i++)
    await s3.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: `${prefix}/${files[i]}`,
        Body: bodies[i],
      }),
    );
  await pool.query(
    "UPDATE assets SET status='ready',output_prefix=$2,output_files=$3,duration=6 WHERE id=$1",
    [asset.id, prefix, JSON.stringify(files)],
  );
  const publicId = asset.playback_ids!.find((p) => p.policy === "public")!.id,
    signedId = asset.playback_ids!.find((p) => p.policy === "signed")!.id;
  expect((await app.inject(`/stream/${publicId}.m3u8`)).statusCode).toBe(200);
  expect((await app.inject(`/stream/${signedId}.m3u8`)).statusCode).toBe(401);
  const additional = await sdk.video.assets.createPlaybackId(asset.id, {
    policy: "signed",
  });
  expect(
    (await sdk.video.assets.retrievePlaybackId(asset.id, additional.id)).id,
  ).toBe(additional.id);
  expect(
    (
      await app.inject({
        url: `/video/v1/playback-ids/${additional.id}`,
        headers: auth(),
      })
    ).json().data.object.id,
  ).toBe(asset.id);
  const key = await sdk.system.signingKeys.create();
  expect(
    (await sdk.system.signingKeys.retrieve(key.id)).private_key,
  ).toBeUndefined();
  const pk = await importPKCS8(
    Buffer.from(key.private_key!, "base64").toString(),
    "RS256",
  );
  const sign = (
    aud = "v",
    sub = signedId,
    exp = Math.floor(Date.now() / 1000) + 60,
    kid = key.id,
  ) =>
    new SignJWT({ kid })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject(sub)
      .setAudience(aud)
      .setExpirationTime(exp)
      .sign(pk);
  const token = await sign();
  const manifest = await app.inject(`/stream/${signedId}.m3u8?token=${token}`);
  expect(manifest.statusCode).toBe(200);
  expect(manifest.body).toContain(`?token=${token}`);
  const child = await app.inject(
    `/stream/${signedId}/v/index.m3u8?token=${token}`,
  );
  expect(child.body).toContain(`/stream/${signedId}/v/init.mp4?token=`);
  expect(
    (
      await app.inject({
        url: `/stream/${signedId}/v/seg.m4s?token=${token}`,
        headers: { range: "bytes=1-3" },
      })
    ).statusCode,
  ).toBe(206);
  for (const invalid of [
    await sign("t"),
    await sign("v", publicId),
    await sign("v", signedId, 1),
    await sign("v", signedId, Math.floor(Date.now() / 1000) + 60, "missing"),
  ])
    expect(
      (await app.inject(`/stream/${signedId}.m3u8?token=${invalid}`))
        .statusCode,
    ).toBe(401);
  expect(
    (await app.inject(`/image/${signedId}/thumbnail.jpg?token=${token}`))
      .statusCode,
  ).toBe(401);
  // This test isolates cached-image authorization; image-api.test.ts verifies real FFmpeg output.
  const imageOptions = normalizeImage("thumbnail", "jpg", {}, 6);
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: `${prefix}/image.jpg`,
      Body: "poster",
    }),
  );
  await pool.query(
    "INSERT INTO image_cache(asset_id,generation,cache_key,options,status,output_prefix,metadata) VALUES($1,1,$2,$3,'ready',$4,'{}')",
    [
      asset.id,
      createHash("sha256").update(JSON.stringify(imageOptions)).digest("hex"),
      JSON.stringify(imageOptions),
      prefix,
    ],
  );
  expect(
    (
      await app.inject(
        `/image/${signedId}/thumbnail.jpg?token=${await sign("t")}`,
      )
    ).statusCode,
  ).toBe(200);
  expect(
    (await app.inject(`/stream/${signedId}/poster.jpg?token=${token}`))
      .statusCode,
  ).toBe(404);
  expect(
    (
      await app.inject(
        `/stream/${signedId}.m3u8?token=${token}&max_resolution=360p`,
      )
    ).statusCode,
  ).toBe(400);
  const unsupportedModifier = await new SignJWT({
    kid: key.id,
    unsupported_modifier: "value",
  })
    .setProtectedHeader({ alg: "RS256" })
    .setAudience("v")
    .setSubject(signedId)
    .setExpirationTime("1m")
    .sign(pk);
  expect(
    (await app.inject(`/stream/${signedId}.m3u8?token=${unsupportedModifier}`))
      .statusCode,
  ).toBe(401);
  await pool.query("UPDATE signing_keys SET tenant_id=$2 WHERE id=$1", [
    key.id,
    tenants[1],
  ]);
  expect(
    (await app.inject(`/stream/${signedId}.m3u8?token=${token}`)).statusCode,
  ).toBe(401);
  await pool.query("UPDATE signing_keys SET tenant_id=$2 WHERE id=$1", [
    key.id,
    tenants[0],
  ]);
  await sdk.video.assets.deletePlaybackId(asset.id, publicId);
  expect((await app.inject(`/stream/${publicId}.m3u8`)).statusCode).toBe(404);
  expect(
    (await app.inject(`/stream/${signedId}.m3u8?token=${token}`)).statusCode,
  ).toBe(200);
  await sdk.system.signingKeys.delete(key.id);
  expect(
    (await app.inject(`/stream/${signedId}.m3u8?token=${token}`)).statusCode,
  ).toBe(401);
  await sdk.video.assets.delete(asset.id);
  expect(
    (await sdk.video.assets.list()).data.some((a) => a.id === asset.id),
  ).toBe(false);
});
it("snapshots events transactionally, signs delivery, retries with stable IDs and hides secrets", async () => {
  const endpoint = await sdk.system.webhooks.create({
    address: "https://receiver.example/events",
  });
  expect(endpoint.signing_secret).toBeTruthy();
  expect(
    (await sdk.system.webhooks.retrieve(endpoint.id)).signing_secret,
  ).toBeUndefined();
  const u = await create({ passthrough: "webhook-fixture" });
  let firstId: string | undefined;
  await dispatchWebhooks(async (_address, body, signature) => {
    const timestamp = signature.match(/^t=(\d+),/)![1];
    expect(signature).toBe(
      `t=${timestamp},v1=${createHmac("sha256", endpoint.signing_secret!).update(`${timestamp}.${body}`).digest("hex")}`,
    );
    const event = await sdk.webhooks.unwrap(
      body,
      { "mux-signature": signature },
      endpoint.signing_secret,
    );
    firstId = event.id;
    expect(event.type).toBe("video.upload.created");
    expect(event.data).not.toHaveProperty("url");
    expect(event.data).toHaveProperty("id", u.id);
    return 503;
  });
  await pool.query(
    "UPDATE webhook_deliveries SET next_attempt_at=now() WHERE endpoint_id=$1",
    [endpoint.id],
  );
  await dispatchWebhooks(async (_address, body) => {
    expect(JSON.parse(body).id).toBe(firstId);
    return 204;
  });
  let delivery = await pool.query(
    "SELECT * FROM webhook_deliveries WHERE event_id=$1",
    [firstId],
  );
  expect(delivery.rows[0].attempts).toBe(2);
  expect(delivery.rows[0].delivered_at).toBeTruthy();
  await put(u, Buffer.from("source"));
  const asset = await assetFor(u.id);
  await pool.query("UPDATE assets SET status='ready' WHERE id=$1", [asset.id]);
  await pool.query(
    "INSERT INTO asset_events(asset_id,generation,type) VALUES($1,1,'ready')",
    [asset.id],
  );
  const ready = await pool.query(
    "SELECT payload FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.ready'",
    [tenants[0]],
  );
  expect(ready.rows).toHaveLength(1);
  await sdk.system.webhooks.update(endpoint.id, { enabled: false });
  let invoked = false;
  await dispatchWebhooks(async () => {
    invoked = true;
    return 200;
  });
  expect(invoked).toBe(false);
  await sdk.system.webhooks.delete(endpoint.id);
});
it("blocks private, metadata and mapped IPv6 destinations for webhook delivery", async () => {
  for (const ip of [
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "fd00::1",
    "2002:7f00:1::",
  ])
    expect(isPublicAddress(ip)).toBe(false);
  expect(isPublicAddress("1.1.1.1")).toBe(true);
  expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
  await expect(
    sendWebhook("http://127.0.0.1/metadata", "{}", "test"),
  ).rejects.toThrow();
  await expect(
    sendWebhook("http://[::ffff:127.0.0.1]/metadata", "{}", "test"),
  ).rejects.toThrow();
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/system/v1/webhooks",
        headers: auth(),
        payload: { address: "http://localhost/secret" },
      })
    ).statusCode,
  ).toBe(400);
});
