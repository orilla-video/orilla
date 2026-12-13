import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Mux from "@mux/ts";
import { decodeJwt, importSPKI, jwtVerify } from "jose";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  uploadFile,
  deletePrefix,
  s3,
} from "../packages/core/infrastructure/storage.js";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import {
  encodeVideo,
  runMediaProcess,
} from "../packages/media/processing/encode.js";
import { Orilla, signPlaybackToken } from "../packages/sdk/src/index.js";

const app = await buildApp(),
  tenant = randomUUID(),
  asset = randomUUID(),
  track = randomUUID();
const access = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  publicId = randomBytes(24).toString("base64url"),
  signedId = randomBytes(24).toString("base64url");
let mux: Mux,
  sdk: Orilla,
  dir: string,
  key: { id: string; private_key: string },
  master: string,
  files: string[];
const variants = (s: string) =>
  Array.from(s.matchAll(/RESOLUTION=(\d+x\d+)/g), (m) => m[1]);
beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Playback modifiers tests",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      access,
      hashSecret(secret),
      tenant,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  const baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  mux = new Mux({
    baseURL,
    tokenId: access,
    tokenSecret: secret,
    maxRetries: 0,
  });
  sdk = new Orilla({ baseURL, tokenId: access, tokenSecret: secret });
  key = await sdk.signingKeys.create();
  dir = await mkdtemp(join(tmpdir(), "playback-modifiers-"));
  const source = join(dir, "source.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=24",
    "-t",
    "1.2",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-threads",
    "1",
    source,
  ]);
  const out = await encodeVideo(source, join(dir, "hls"));
  files = out.files;
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files,variants,duration,mux_managed) VALUES($1,$2,$3,'Modifiers','source.mp4','ready','fixture-unused',1,$4,$5,$6,$7,true)",
    [
      asset,
      tenant,
      randomUUID(),
      `assets/${asset}/hls`,
      JSON.stringify(files),
      JSON.stringify(out.variants),
      out.duration,
    ],
  );
  for (const f of files)
    await uploadFile(`assets/${asset}/hls/${f}`, join(out.directory, f));
  await uploadFile(`assets/${asset}/static/highest.mp4`, source);
  master = await (
    await s3.send(
      new GetObjectCommand({
        Bucket: config.bucket,
        Key: `assets/${asset}/hls/master.m3u8`,
      }),
    )
  ).Body!.transformToString();
  for (const [id, policy] of [
    [publicId, "public"],
    [signedId, "signed"],
  ])
    await pool.query(
      "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,$3)",
      [id, asset, policy],
    );
  await pool.query(
    "INSERT INTO static_renditions(id,asset_id,resolution,name,status,output_prefix) VALUES($1,$2,'highest','highest.mp4','ready',$3)",
    [randomUUID(), asset, `assets/${asset}/static`],
  );
  const vtt = join(dir, "caption.vtt");
  await writeFile(vtt, "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nCaption\n");
  await uploadFile(`assets/${asset}/text/track.vtt`, vtt);
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,status,output_prefix) VALUES($1,$2,'subtitles','es','Spanish','ready',$3)",
    [track, asset, `assets/${asset}/text`],
  );
}, 60000);
afterAll(async () => {
  await deletePrefix(`assets/${asset}/`);
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await app.close();
  await pool.end();
  if (dir) await rm(dir, { recursive: true, force: true });
});
const signed = (params: Record<string, unknown> = {}) =>
  mux.jwt.signPlaybackId(signedId, {
    keyId: key.id,
    keySecret: key.private_key,
    expiration: "5m",
    params: params as Record<string, string>,
  });

it("public master filters and orders actual S3 renditions, preserves captions and stored bytes", async () => {
  const response = await app.inject(
    `/stream/${publicId}.m3u8?min_resolution=480p&max_resolution=720p&rendition_order=desc&default_subtitles_lang=es`,
  );
  expect(response.statusCode).toBe(200);
  expect(variants(response.body)).toEqual(["1280x720", "852x480"]);
  expect(response.body).toContain("DEFAULT=YES");
  expect(response.body).toContain('SUBTITLES="subs"');
  const caption = /URI="([^"]+\/text\/[^\"]+)"/.exec(response.body)![1];
  expect((await app.inject(new URL(caption).pathname)).statusCode).toBe(200);
  const head = await app.inject({
    method: "HEAD",
    url: `/stream/${publicId}.m3u8?max_resolution=360p`,
  });
  expect(head.statusCode).toBe(200);
  expect(head.body).toBe("");
  const stored = await s3.send(
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: `assets/${asset}/hls/master.m3u8`,
    }),
  );
  expect(await stored.Body!.transformToString()).toBe(master);
  expect(variants((await app.inject(`/stream/${publicId}.m3u8`)).body)).toEqual(
    ["640x360", "852x480", "1280x720"],
  );
});
it("signed modifiers come from verified claims and cannot be overridden in queries", async () => {
  const token = await signed({
      max_resolution: "480p",
      rendition_order: "desc",
      default_subtitles_lang: "es",
    }),
    url = `/stream/${signedId}.m3u8?token=${token}`;
  const response = await app.inject(url);
  expect(response.statusCode).toBe(200);
  expect(variants(response.body)).toEqual(["852x480", "640x360"]);
  expect(response.body).toContain("DEFAULT=YES");
  for (const query of [
    "max_resolution=720p",
    "max_resolution=480p",
    "min_resolution=270p",
    "rendition_order=desc",
  ])
    expect((await app.inject(url + "&" + query)).statusCode).toBe(400);
});
it("validates exact scalar parameters and signed claim values", async () => {
  for (const query of [
    "max_resolution=721p",
    "min_resolution=",
    "rendition_order=asc",
    "max_resolution=720p&max_resolution=360p",
    "min_resolution=720p&max_resolution=360p",
    "unknown_modifier=true",
  ])
    expect(
      (await app.inject(`/stream/${publicId}.m3u8?${query}`)).statusCode,
    ).toBe(400);
  for (const params of [
    { max_resolution: 720 },
    { max_resolution: null },
    { min_resolution: ["360p"] },
    { rendition_order: "asc" },
    { min_resolution: "720p", max_resolution: "360p" },
  ])
    expect(
      (
        await app.inject(
          `/stream/${signedId}.m3u8?token=${await signed(params)}`,
        )
      ).statusCode,
    ).toBe(401);
  const imageToken = await mux.jwt.signPlaybackId(signedId, {
    keyId: key.id,
    keySecret: key.private_key,
    type: "thumbnail",
    params: { max_resolution: "360p" },
  });
  expect(
    (await app.inject(`/image/${signedId}/thumbnail.jpg?token=${imageToken}`))
      .statusCode,
  ).toBe(401);
});
it("manifest selection leaves authorized direct HLS children and static downloads accessible", async () => {
  const token = await signed({ max_resolution: "360p" });
  const response = await app.inject(`/stream/${signedId}.m3u8?token=${token}`);
  expect(response.statusCode).toBe(200);
  expect(variants(response.body)).toEqual(["640x360"]);
  const high = files.find(
    (f) => f.endsWith("index.m3u8") && f.includes("720"),
  )!;
  expect(high).toBeTruthy();
  expect(
    (await app.inject(`/stream/${signedId}/${high}?token=${token}`)).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        url: `/stream/${signedId}/highest.mp4?token=${token}`,
        headers: { range: "bytes=0-7" },
      })
    ).statusCode,
  ).toBe(206);
  expect(
    (await app.inject(`/stream/${publicId}/highest.mp4?max_resolution=360p`))
      .statusCode,
  ).toBe(400);
});
it("descriptor forwards public modifiers to master only and rejects signed modifier queries", async () => {
  const descriptor = await app.inject(
    `/playback/${publicId}?max_resolution=360p&rendition_order=desc`,
  );
  expect(descriptor.statusCode).toBe(200);
  const data = descriptor.json(),
    url = new URL(data.url);
  expect(url.searchParams.get("max_resolution")).toBe("360p");
  expect(url.searchParams.get("rendition_order")).toBe("desc");
  expect(new URL(data.posterUrl).search).toBe("");
  expect(new URL(data.textTracks[0].url).search).toBe("");
  expect(variants((await app.inject(url.pathname + url.search)).body)).toEqual([
    "640x360",
  ]);
  const token = await signed({ min_resolution: "720p" });
  expect(
    (await app.inject(`/playback/${signedId}?playback-token=${token}`))
      .statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject(
        `/playback/${signedId}?playback-token=${token}&min_resolution=720p`,
      )
    ).statusCode,
  ).toBe(400);
});
it("modifiers coexist with current restrictions and revocation", async () => {
  const rule = await sdk.playbackRestrictions.create({
    referrer: { allowed_domains: ["allowed.example"] },
  });
  const token = await signed({
      max_resolution: "360p",
      playback_restriction_id: rule.id,
    }),
    url = `/stream/${signedId}.m3u8?token=${token}`;
  expect(
    (
      await app.inject({
        url,
        headers: { referer: "https://allowed.example/" },
      })
    ).statusCode,
  ).toBe(200);
  expect((await app.inject(url)).statusCode).toBe(403);
  await sdk.playbackRestrictions.delete(rule.id);
  expect(
    (
      await app.inject({
        url,
        headers: { referer: "https://allowed.example/" },
      })
    ).statusCode,
  ).toBe(403);
  const extra = await sdk.assets.createPlaybackId(asset, "signed"),
    t = await mux.jwt.signPlaybackId(extra.id, {
      keyId: key.id,
      keySecret: key.private_key,
      params: { min_resolution: "720p" },
    });
  await sdk.assets.deletePlaybackId(asset, extra.id);
  expect(
    (await app.inject(`/stream/${extra.id}.m3u8?token=${t}`)).statusCode,
  ).toBe(404);
  const extraKey = await sdk.signingKeys.create(),
    keyToken = await signPlaybackToken(signedId, extraKey, {
      playbackModifiers: { maxResolution: "360p" },
    });
  expect(
    (await app.inject(`/stream/${signedId}.m3u8?token=${keyToken}`)).statusCode,
  ).toBe(200);
  await sdk.signingKeys.delete(extraKey.id);
  expect(
    (await app.inject(`/stream/${signedId}.m3u8?token=${keyToken}`)).statusCode,
  ).toBe(401);
});
it("rechecks current policy after storage returns a modifier-filtered master", async () => {
  const rule = await sdk.playbackRestrictions.create({
      referrer: { allowed_domains: ["allowed.example"] },
    }),
    token = await signed({
      max_resolution: "360p",
      playback_restriction_id: rule.id,
    });
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    original = s3.send.bind(s3);
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const c = command as {
      constructor: { name: string };
      input: { Key?: string };
    };
    if (
      c.constructor.name === "GetObjectCommand" &&
      c.input.Key === `assets/${asset}/hls/master.m3u8`
    ) {
      entered();
      await gate;
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
  }) as typeof s3.send);
  const pending = app
    .inject({
      url: `/stream/${signedId}.m3u8?token=${token}`,
      headers: { referer: "https://allowed.example/" },
    })
    .then((response) => response);
  try {
    await Promise.race([
      started,
      pending.then((r) => {
        throw Error("Response returned before storage gate: " + r.statusCode);
      }),
    ]);
    await sdk.playbackRestrictions.delete(rule.id);
    release();
    expect((await pending).statusCode).toBe(403);
  } finally {
    release();
    await pending;
    spy.mockRestore();
  }
});
it("owned SDK URLs and cryptographically verified JWTs expose modifiers without query overrides", async () => {
  const opts = {
    maxResolution: "480p",
    minResolution: "360p",
    renditionOrder: "desc",
  } as const;
  const url = new URL(sdk.media.hlsURL(publicId, undefined, opts));
  expect(url.search).toBe(
    "?max_resolution=480p&min_resolution=360p&rendition_order=desc",
  );
  expect(new URL(sdk.media.embedURL(publicId, undefined, opts)).search).toBe(
    url.search,
  );
  expect(() => sdk.media.hlsURL(signedId, "token", opts)).toThrow();
  const options = {
      playbackModifiers: { ...opts },
      playbackRestrictionId: "original-rule",
    },
    mutableKey = { ...key };
  const promise = signPlaybackToken(signedId, mutableKey, options);
  options.playbackModifiers.maxResolution = "720p" as "480p";
  options.playbackRestrictionId = "changed-rule";
  mutableKey.id = "changed-key";
  const token = await promise,
    claims = decodeJwt(token);
  expect(claims).toMatchObject({
    kid: key.id,
    max_resolution: "480p",
    min_resolution: "360p",
    rendition_order: "desc",
    playback_restriction_id: "original-rule",
  });
  const pub = (
    await pool.query("SELECT public_key FROM signing_keys WHERE id=$1", [
      key.id,
    ])
  ).rows[0].public_key;
  await expect(
    jwtVerify(token, await importSPKI(pub, "RS256"), {
      audience: "v",
      subject: signedId,
    }),
  ).resolves.toBeTruthy();
  await expect(
    signPlaybackToken(signedId, key, {
      audience: "t",
      playbackModifiers: opts,
    }),
  ).rejects.toThrow();
});
