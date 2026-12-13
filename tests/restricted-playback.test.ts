import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SignJWT, importPKCS8, decodeJwt } from "jose";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  s3,
  uploadFile,
  deletePrefix,
} from "../packages/core/infrastructure/storage.js";
import {
  encodeVideo,
  runMediaProcess,
} from "../packages/media/processing/encode.js";
import {
  normalizeImage,
  renderImage,
} from "../packages/media/processing/images.js";

const app = await buildApp(),
  tenant = randomUUID(),
  foreignTenant = randomUUID(),
  asset = randomUUID(),
  track = randomUUID();
const playback = randomBytes(24).toString("base64url"),
  publicId = randomBytes(24).toString("base64url"),
  token = randomUUID(),
  secret = randomBytes(24).toString("hex");
const allowed = {
    referer: "https://allowed.example/watch",
    "user-agent": "Mozilla/5.0",
  },
  ownHeaders = {
    referer: new URL(config.publicUrl).origin + "/",
    "user-agent": "Mozilla/5.0",
  };
let sdk: Mux,
  baseURL: string,
  dir: string,
  key: { id: string; private_key: string },
  privateKey: Awaited<ReturnType<typeof importPKCS8>>,
  files: string[];
beforeAll(async () => {
  for (const id of [tenant, foreignTenant])
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Restricted playback tests",
    ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      token,
      hashSecret(secret),
      tenant,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  sdk = new Mux({
    baseURL,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
  key = (await sdk.system.signingKeys.create()) as typeof key;
  privateKey = await importPKCS8(
    Buffer.from(key.private_key, "base64").toString(),
    "RS256",
  );
  dir = await mkdtemp(join(tmpdir(), "restricted-playback-"));
  const source = join(dir, "source.mp4");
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
    "sine=frequency=440:sample_rate=44100",
    "-t",
    "1.2",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-threads",
    "1",
    "-c:a",
    "aac",
    source,
  ]);
  const output = await encodeVideo(source, join(dir, "hls"));
  files = output.files.filter((f) => /\.(m3u8|mp4|m4s)$/.test(f));
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files,variants,duration,mux_managed) VALUES($1,$2,$3,'Restrictions','source.mp4','ready',$4,1,$5,$6,$7,$8,true)",
    [
      asset,
      tenant,
      randomUUID(),
      `assets/${asset}/source`,
      `assets/${asset}/hls`,
      JSON.stringify(output.files),
      JSON.stringify(output.variants),
      output.duration,
    ],
  );
  for (const f of output.files)
    await uploadFile(`assets/${asset}/hls/${f}`, join(output.directory, f));
  await uploadFile(`assets/${asset}/source`, source);
  await uploadFile(`assets/${asset}/static/highest.mp4`, source);
  for (const [id, policy] of [
    [playback, "signed"],
    [publicId, "public"],
  ])
    await pool.query(
      "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,$3)",
      [id, asset, policy],
    );
  await pool.query(
    "INSERT INTO static_renditions(id,asset_id,resolution,name,status,output_prefix) VALUES($1,$2,'highest','highest.mp4','ready',$3)",
    [randomUUID(), asset, `assets/${asset}/static`],
  );
  const caption = join(dir, "track.vtt");
  await writeFile(
    caption,
    "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nCaption\n",
  );
  await uploadFile(`assets/${asset}/text/track.vtt`, caption);
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,status,output_prefix) VALUES($1,$2,'subtitles','en','Captions','ready',$3)",
    [track, asset, `assets/${asset}/text`],
  );
  for (const [kind, format] of [
    ["thumbnail", "jpg"],
    ["animated", "gif"],
    ["storyboard", "jpg"],
  ] as const) {
    const options = normalizeImage(kind, format, {}, output.duration),
      file = join(dir, `image.${format}`),
      metadata = await renderImage(source, file, options),
      prefix = `assets/${asset}/images/${kind}`;
    await uploadFile(prefix + `/image.${format}`, file);
    await pool.query(
      "INSERT INTO image_cache(asset_id,generation,cache_key,options,status,output_prefix,metadata) VALUES($1,1,$2,$3,'ready',$4,$5)",
      [
        asset,
        createHash("sha256").update(JSON.stringify(options)).digest("hex"),
        JSON.stringify(options),
        prefix,
        JSON.stringify(metadata),
      ],
    );
  }
}, 60000);
afterAll(async () => {
  await deletePrefix(`assets/${asset}/`);
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreignTenant],
  ]);
  await app.close();
  await pool.end();
  if (dir) await rm(dir, { recursive: true, force: true });
});
const restriction = () =>
  sdk.video.playbackRestrictions.create({
    referrer: { allowed_domains: ["allowed.example"] },
    user_agent: {
      allow_no_user_agent: false,
      allow_high_risk_user_agent: false,
    },
  });
async function jwt(
  id: unknown,
  audience: "v" | "t" | "g" | "s" = "v",
  subject = playback,
  issuedAt?: number,
) {
  return new SignJWT({
    kid: key.id,
    ...(issuedAt === undefined ? {} : { iat: issuedAt }),
    ...(id === undefined ? {} : { playback_restriction_id: id }),
  })
    .setProtectedHeader({ alg: "RS256" })
    .setSubject(subject)
    .setAudience(audience)
    .setExpirationTime("5m")
    .sign(privateKey);
}
const media = (id: string, t: string, file = "master.m3u8") =>
  `/stream/${id}${file === "master.m3u8" ? ".m3u8" : "/" + file}?token=${encodeURIComponent(t)}`;

it("only a signed restriction claim activates rules; public and unrestricted JWTs retain access", async () => {
  const r = await restriction(),
    t = await jwt(r.id);
  expect(
    (await app.inject({ url: media(playback, t), headers: allowed }))
      .statusCode,
  ).toBe(200);
  expect((await app.inject(media(playback, t))).statusCode).toBe(403);
  expect(
    (
      await app.inject({
        url: media(playback, t),
        headers: { ...allowed, referer: "https://other.example/" },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        url: media(playback, t),
        headers: { ...allowed, "user-agent": "curl/8" },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (await app.inject(media(playback, await jwt(undefined)))).statusCode,
  ).toBe(200);
  expect((await app.inject(`/stream/${publicId}.m3u8`)).statusCode).toBe(200);
  expect(
    (
      await app.inject(
        `/stream/${publicId}.m3u8?playback_restriction_id=${r.id}`,
      )
    ).statusCode,
  ).toBe(400);
});
it("all HLS files, static ranges and caption playlists/raw VTT enforce the same policy", async () => {
  const r = await restriction(),
    t = await jwt(r.id);
  for (const f of [
    ...files,
    "highest.mp4",
    `text/${track}.m3u8`,
    `text/${track}.vtt`,
  ]) {
    const url = media(playback, t, f);
    expect((await app.inject({ url, headers: allowed })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: "HEAD", url, headers: allowed })).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "HEAD",
          url,
          headers: { ...allowed, referer: "https://denied.example" },
        })
      ).statusCode,
    ).toBe(403);
    if (/\.(mp4|m4s|vtt)$/.test(f))
      expect(
        (await app.inject({ url, headers: { ...allowed, range: "bytes=0-7" } }))
          .statusCode,
      ).toBe(206);
  }
});
it("thumbnail GIF and storyboard metadata/image all apply their restriction claim without leaking it as image options", async () => {
  const r = await restriction();
  for (const [file, aud] of [
    ["thumbnail.jpg", "t"],
    ["animated.gif", "g"],
    ["storyboard.json", "s"],
    ["storyboard.vtt", "s"],
    ["storyboard.jpg", "s"],
  ] as const) {
    const t = await jwt(r.id, aud),
      url = `/image/${playback}/${file}?token=${encodeURIComponent(t)}`;
    expect((await app.inject({ url, headers: allowed })).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "HEAD",
          url,
          headers: { ...allowed, referer: "https://denied.example" },
        })
      ).statusCode,
    ).toBe(403);
  }
});
it("unknown foreign and deleted restrictions fail closed; malformed restriction claims fail authentication", async () => {
  const r = await restriction();
  await pool.query(
    "UPDATE playback_restrictions SET tenant_id=$2 WHERE id=$1",
    [r.id, foreignTenant],
  );
  expect(
    (
      await app.inject({
        url: media(playback, await jwt(r.id)),
        headers: allowed,
      })
    ).statusCode,
  ).toBe(403);
  await pool.query("DELETE FROM playback_restrictions WHERE id=$1", [r.id]);
  expect(
    (
      await app.inject({
        url: media(playback, await jwt(r.id)),
        headers: allowed,
      })
    ).statusCode,
  ).toBe(403);
  for (const id of [null, {}, [], false, "", 123])
    expect(
      (
        await app.inject({
          url: media(playback, await jwt(id)),
          headers: allowed,
        })
      ).statusCode,
    ).toBe(401);
});
it("policy updates apply to already issued tokens, including the no-referrer and user-agent flags", async () => {
  const r = await restriction(),
    t = await jwt(r.id),
    url = media(playback, t);
  await sdk.video.playbackRestrictions.updateReferrer(r.id, {
    allowed_domains: [],
    allow_no_referrer: true,
  });
  expect(
    (await app.inject({ url, headers: { "user-agent": "Mozilla/5.0" } }))
      .statusCode,
  ).toBe(200);
  expect((await app.inject({ url, headers: allowed })).statusCode).toBe(403);
  await sdk.video.playbackRestrictions.updateUserAgent(r.id, {
    allow_no_user_agent: true,
    allow_high_risk_user_agent: true,
  });
  expect((await app.inject(url)).statusCode).toBe(200);
  await sdk.video.playbackRestrictions.delete(r.id);
  expect((await app.inject(url)).statusCode).toBe(403);
});
it("a legacy rendition uses current restriction rules and revokes independently of HLS", async () => {
  const r = await restriction(),
    t = await jwt(r.id);
  await uploadFile(
    `assets/${asset}/legacy/capped-1080p.mp4`,
    join(dir, "source.mp4"),
  );
  await pool.query(
    "INSERT INTO legacy_mp4_exports(asset_id,mode,status,asset_generation,output_prefix,files) VALUES($1,'capped-1080p','ready',1,$2,$3)",
    [
      asset,
      `assets/${asset}/legacy`,
      JSON.stringify([
        { name: "capped-1080p.mp4", ext: "mp4", filesize: "1", bitrate: 1 },
      ]),
    ],
  );
  try {
    expect(
      (
        await app.inject({
          url: media(playback, t, "capped-1080p.mp4"),
          headers: allowed,
        })
      ).statusCode,
    ).toBe(200);
    await sdk.video.playbackRestrictions.updateReferrer(r.id, {
      allowed_domains: [],
    });
    expect(
      (
        await app.inject({
          url: media(playback, t, "capped-1080p.mp4"),
          headers: allowed,
        })
      ).statusCode,
    ).toBe(403);
  } finally {
    await pool.query("DELETE FROM legacy_mp4_exports WHERE asset_id=$1", [
      asset,
    ]);
  }
});
it.each(["master.m3u8", "highest.mp4", `text/${track}.vtt`, "thumbnail.jpg"])(
  "rechecks restriction changes while storage is pending for %s",
  async (file) => {
    const r = await restriction(),
      t = await jwt(r.id, file === "thumbnail.jpg" ? "t" : "v"),
      url =
        file === "thumbnail.jpg"
          ? `/image/${playback}/thumbnail.jpg?token=${encodeURIComponent(t)}`
          : media(playback, t, file),
      original = s3.send.bind(s3);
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
      const c = command as {
        constructor: { name: string };
        input: { Key?: string };
      };
      if (
        c.constructor.name === "GetObjectCommand" &&
        c.input.Key?.endsWith(
          file === "master.m3u8"
            ? "/master.m3u8"
            : file === "highest.mp4"
              ? "/highest.mp4"
              : file === "thumbnail.jpg"
                ? "/image.jpg"
                : "/track.vtt",
        )
      ) {
        entered();
        await gate;
      }
      return (original as (...a: unknown[]) => unknown)(command, ...args);
    }) as typeof s3.send);
    const pending = Promise.resolve(app.inject({ url, headers: allowed }));
    try {
      await Promise.race([
        started,
        pending.then((r) => {
          throw Error("Response returned before storage gate: " + r.statusCode);
        }),
      ]);
      await sdk.video.playbackRestrictions.updateReferrer(r.id, {
        allowed_domains: [],
      });
      release();
      expect((await pending).statusCode).toBe(403);
    } finally {
      release();
      await pending;
      spy.mockRestore();
    }
  },
);
it("restricted iframe mints a bound parent context and rechecks current policy on delegated media", async () => {
  const r = await restriction(),
    t = await jwt(r.id),
    url = `/embed/${playback}?playback-token=${encodeURIComponent(t)}`;
  const html = await app.inject({ url, headers: allowed });
  expect(html.statusCode).toBe(200);
  const context = html.body.match(
    /name="orilla-embed-context" content="([A-Za-z0-9_.-]+)"/,
  )?.[1];
  expect(context).toBeTruthy();
  expect(html.headers["referrer-policy"]).toBe("origin");
  expect(html.headers["content-security-policy"]).toContain(
    "frame-ancestors https://allowed.example",
  );
  expect(html.body).toMatch(/<meta name="referrer" content="origin"/);
  const descriptorURL = `/playback/${playback}?playback-token=${encodeURIComponent(t)}&embed-context=${encodeURIComponent(context!)}`;
  const descriptor = await app.inject({
    url: descriptorURL,
    headers: ownHeaders,
  });
  expect(descriptor.statusCode).toBe(200);
  const path =
    new URL(descriptor.json().url).pathname +
    new URL(descriptor.json().url).search;
  expect(path).toContain("embed-context=");
  expect(
    (await app.inject({ url: path, headers: ownHeaders })).statusCode,
  ).toBe(200);
  expect((await app.inject({ url: path, headers: allowed })).statusCode).toBe(
    403,
  );
  expect(
    (
      await app.inject({
        url: path,
        headers: { ...ownHeaders, "user-agent": "Other browser" },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        url: path.replace(context!, context!.slice(0, -2) + "xx"),
        headers: ownHeaders,
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await app.inject({
        url: descriptorURL.replace(
          encodeURIComponent(t),
          encodeURIComponent(
            await jwt(r.id, "v", playback, Math.floor(Date.now() / 1000)),
          ),
        ),
        headers: ownHeaders,
      })
    ).statusCode,
  ).toBe(401);
  await sdk.video.playbackRestrictions.updateReferrer(r.id, {
    allowed_domains: [],
  });
  expect(
    (await app.inject({ url: path, headers: ownHeaders })).statusCode,
  ).toBe(403);
  expect((await app.inject({ url, headers: allowed })).statusCode).toBe(403);
});
it("owned SDK signs the restriction claim and exposes all six resource operations", async () => {
  const { Orilla, signPlaybackToken } = await import(
    "../packages/sdk/src/index.js"
  );
  const client = new Orilla({ baseURL, tokenId: token, tokenSecret: secret });
  const r = await client.playbackRestrictions.create({
    referrer: { allowed_domains: ["allowed.example"] },
  });
  const t = await signPlaybackToken(playback, key, {
    playbackRestrictionId: r.id,
  });
  expect(decodeJwt(t).playback_restriction_id).toBe(r.id);
  expect(
    (await app.inject({ url: media(playback, t), headers: allowed }))
      .statusCode,
  ).toBe(200);
  expect(
    (await client.playbackRestrictions.list()).data.some((x) => x.id === r.id),
  ).toBe(true);
  await client.playbackRestrictions.updateReferrer(r.id, {
    allowed_domains: ["*"],
    allow_no_referrer: true,
  });
  await client.playbackRestrictions.updateUserAgent(r.id, {
    allow_no_user_agent: true,
    allow_high_risk_user_agent: true,
  });
  expect(
    (await client.playbackRestrictions.retrieve(r.id)).referrer.allowed_domains,
  ).toEqual(["*"]);
  await client.playbackRestrictions.delete(r.id);
});

it("expired contexts cannot extend a valid original JWT and cannot be reused for another playback ID", async () => {
  const r = await restriction(),
    t = await jwt(r.id),
    { mintEmbedContext } = await import(
      "../packages/core/assets/embed-context.js"
    );
  const expired = await mintEmbedContext({
    tenantId: tenant,
    playbackId: playback,
    tokens: [t],
    referer: allowed.referer,
    userAgent: allowed["user-agent"],
    expiresAt: new Date(Date.now() - 10000).toISOString(),
  });
  const url =
    media(playback, t) + "&embed-context=" + encodeURIComponent(expired);
  expect(
    (await app.inject({ url: media(playback, t), headers: allowed }))
      .statusCode,
  ).toBe(200);
  expect((await app.inject({ url, headers: ownHeaders })).statusCode).toBe(401);
  const other = await sdk.video.assets.createPlaybackId(asset, {
      policy: "signed",
    }),
    otherToken = await jwt(r.id, "v", other.id!);
  const wrong = await mintEmbedContext({
    tenantId: tenant,
    playbackId: playback,
    tokens: [otherToken],
    referer: allowed.referer,
    userAgent: allowed["user-agent"],
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  });
  expect(
    (
      await app.inject({
        url:
          media(other.id!, otherToken) +
          "&embed-context=" +
          encodeURIComponent(wrong),
        headers: ownHeaders,
      })
    ).statusCode,
  ).toBe(401);
});

it("iframe delegation retains original signing-key and playback-ID revocation", async () => {
  const { signPlaybackToken } = await import("../packages/sdk/src/index.js"),
    r = await restriction();
  for (const revoke of ["key", "playback"] as const) {
    const signing = await sdk.system.signingKeys.create(),
      p = await sdk.video.assets.createPlaybackId(asset, { policy: "signed" }),
      t = await signPlaybackToken(
        p.id!,
        { id: signing.id!, private_key: signing.private_key! },
        { playbackRestrictionId: r.id },
      );
    const html = await app.inject({
        url: `/embed/${p.id}?playback-token=${encodeURIComponent(t)}`,
        headers: allowed,
      }),
      context = html.body.match(
        /name="orilla-embed-context" content="([A-Za-z0-9_.-]+)"/,
      )?.[1];
    expect(context).toBeTruthy();
    const url =
      media(p.id!, t) + "&embed-context=" + encodeURIComponent(context!);
    expect((await app.inject({ url, headers: ownHeaders })).statusCode).toBe(
      200,
    );
    if (revoke === "key") await sdk.system.signingKeys.delete(signing.id!);
    else await sdk.video.assets.deletePlaybackId(asset, p.id!);
    expect((await app.inject({ url, headers: ownHeaders })).statusCode).toBe(
      revoke === "key" ? 401 : 404,
    );
  }
});
