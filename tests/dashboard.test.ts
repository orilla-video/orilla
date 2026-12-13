import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { hashPassword } from "../packages/core/identity/passwords.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
const app = await buildApp(),
  org = randomUUID(),
  env = randomUUID();
const users = ["admin", "viewer", "outsider"].map((role) => ({
  id: randomUUID(),
  email: `${role}-${randomUUID()}@example.test`,
  role,
}));
const password = "Dashboard test password 123!";
type Session = { cookie: string; csrf: string };
const sessions: Session[] = [];
const createdUsers: string[] = [];
const headers = (s: Session = sessions[0]) => ({
  cookie: s.cookie,
  "x-csrf-token": s.csrf,
  origin: config.webOrigin,
});
async function login(email: string, pass = password) {
  const r = await app.inject({
    method: "POST",
    url: "/dashboard/login",
    headers: { origin: config.webOrigin },
    payload: { email, password: pass },
  });
  expect(r.statusCode, r.body).toBe(200);
  return {
    cookie: String(r.headers["set-cookie"]).split(";")[0],
    csrf: r.json().csrf,
  };
}
beforeAll(async () => {
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
    org,
    "Dashboard test",
  ]);
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    env,
    "Dashboard test",
  ]);
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
    [env, org, "Principal"],
  );
  const hash = await hashPassword(password);
  for (const u of users) {
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
      [u.id, u.email, u.role, hash],
    );
    if (u.role !== "outsider")
      await pool.query(
        "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
        [org, u.id, u.role],
      );
    sessions.push(await login(u.email));
  }
});
afterAll(async () => {
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(
      `DELETE FROM ${table} WHERE asset_id IN(SELECT a.id FROM assets a JOIN environments e ON e.id=a.tenant_id WHERE e.organization_id=$1)`,
      [org],
    );
  await pool.query(
    "DELETE FROM assets WHERE tenant_id IN(SELECT id FROM environments WHERE organization_id=$1)",
    [org],
  );
  await pool.query(
    "DELETE FROM tenants WHERE id IN(SELECT id FROM environments WHERE organization_id=$1)",
    [org],
  );
  await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
  await pool.query("DELETE FROM dashboard_users WHERE id=ANY($1::uuid[])", [
    [...users.map((u) => u.id), ...createdUsers],
  ]);
  await pool.query(
    "DELETE FROM login_attempts WHERE key_hash=ANY($1::text[])",
    [[digest("ip:127.0.0.1"), ...users.map((u) => digest("email:" + u.email))]],
  );
  await app.close();
  await pool.end();
});
it("uses HttpOnly sessions and restores CSRF after reload without exposing passwords", async () => {
  const r = await app.inject({
    method: "POST",
    url: "/dashboard/login",
    headers: { origin: config.webOrigin },
    payload: { email: users[0].email, password },
  });
  expect(r.headers["set-cookie"]).toContain("HttpOnly");
  expect(r.headers["set-cookie"]).toContain("SameSite=Strict");
  expect(r.body).not.toContain(password);
  expect(r.body).not.toContain("password_hash");
  const me = await app.inject({
    url: "/dashboard/session",
    headers: headers(),
  });
  expect(me.json().user.email).toBe(users[0].email);
  expect(me.json().csrf).toBe(sessions[0].csrf);
  expect((await app.inject("/dashboard/session")).statusCode).toBe(401);
});
it("rejects forged origins, absent CSRF, invalid sessions and expired sessions", async () => {
  for (const h of [
    { ...headers(), origin: "https://foreign.example" },
    { ...headers(), "x-csrf-token": "wrong" },
  ])
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/dashboard/organizations/${org}/environments`,
          headers: h,
          payload: { name: "Denied" },
        })
      ).statusCode,
    ).toBe(403);
  const old = await login(users[0].email);
  await pool.query(
    "UPDATE dashboard_sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
    [digest(old.cookie.split("=")[1])],
  );
  expect(
    (await app.inject({ url: "/dashboard/session", headers: headers(old) }))
      .statusCode,
  ).toBe(401);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/dashboard/login",
        headers: { origin: "https://foreign.example" },
        payload: { email: users[0].email, password },
      })
    ).statusCode,
  ).toBe(403);
});
it("enforces organization and environment access including legacy library mutations", async () => {
  const list = await app.inject({
    url: "/dashboard/organizations",
    headers: headers(),
  });
  expect(list.json().data[0].environments[0].id).toBe(env);
  expect(
    (
      await app.inject({
        url: "/dashboard/organizations",
        headers: headers(sessions[2]),
      })
    ).json().data,
  ).toEqual([]);
  expect(
    (
      await app.inject({
        url: "/v1/assets",
        headers: { ...headers(sessions[1]), "x-environment-id": env },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/v1/uploads",
        headers: { ...headers(sessions[1]), "x-environment-id": env },
        payload: {},
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        url: "/v1/assets",
        headers: { ...headers(sessions[2]), "x-environment-id": env },
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await app.inject({
        url: `/dashboard/environments/${env}/tokens`,
        headers: headers(sessions[1]),
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/dashboard/organizations/${org}/environments`,
        headers: headers(sessions[1]),
        payload: { name: "Denied" },
      })
    ).statusCode,
  ).toBe(403);
});
it("creates isolated environments and scoped API tokens, then revokes them", async () => {
  const r = await app.inject({
    method: "POST",
    url: `/dashboard/organizations/${org}/environments`,
    headers: headers(),
    payload: { name: "Staging", type: "development" },
  });
  expect(r.statusCode, r.body).toBe(201);
  const id = r.json().id;
  const t = await app.inject({
    method: "POST",
    url: `/dashboard/environments/${id}/tokens`,
    headers: headers(),
    payload: { name: "Reader", scopes: ["video:read"] },
  });
  expect(t.statusCode, t.body).toBe(201);
  const token = t.json(),
    basic = {
      authorization:
        "Basic " +
        Buffer.from(`${token.id}:${token.secret}`).toString("base64"),
    };
  const identity = await app.inject({
    url: "/system/v1/whoami",
    headers: basic,
  });
  expect(identity.statusCode).toBe(200);
  expect(identity.json().data).toMatchObject({
    access_token_name: "Reader",
    environment_name: "Staging",
    environment_type: "development",
    environment_id: id,
    organization_id: org,
    permissions: ["video:read"],
  });
  expect(
    (await app.inject({ url: "/video/v1/assets", headers: basic })).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/video/v1/uploads",
        headers: basic,
        payload: { cors_origin: "*" },
      })
    ).statusCode,
  ).toBe(403);
  const list = await app.inject({
    url: `/dashboard/environments/${id}/tokens`,
    headers: headers(),
  });
  expect(list.body).not.toContain(token.secret);
  expect(list.json().data[0].name).toBe("Reader");
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `/dashboard/environments/${env}/tokens/${token.id}`,
        headers: headers(),
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `/dashboard/environments/${id}/tokens/${token.id}`,
        headers: headers(),
      })
    ).statusCode,
  ).toBe(204);
  expect(
    (await app.inject({ url: "/video/v1/assets", headers: basic })).statusCode,
  ).toBe(401);
});
it("imports with session permissions and idempotent retries, and edits only authorized metadata", async () => {
  const key = randomUUID(),
    url = "https://public.example/video.mp4?signature=secret-test-source";
  const admin = {
    ...headers(),
    "x-environment-id": env,
    "idempotency-key": key,
  };
  const send = () =>
    app.inject({
      method: "POST",
      url: "/v1/assets/import",
      headers: admin,
      payload: { url, title: "Imported with session" },
    });
  const results = await Promise.all([send(), send(), send()]);
  expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201]);
  const a = results[0].json();
  expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
  expect(results[0].body).not.toContain("secret-test-source");
  expect(
    (await pool.query("SELECT * FROM job_outbox WHERE asset_id=$1", [a.id]))
      .rowCount,
  ).toBe(1);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/v1/assets/import",
        headers: admin,
        payload: { url, title: "Changed" },
      })
    ).statusCode,
  ).toBe(409);
  for (const [session, status] of [
    [sessions[1], 403],
    [sessions[2], 404],
  ] as const) {
    const denied = {
      ...headers(session),
      "x-environment-id": env,
      "idempotency-key": randomUUID(),
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/assets/import",
          headers: denied,
          payload: { url },
        })
      ).statusCode,
    ).toBe(status);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/v1/assets/${a.id}`,
          headers: denied,
          payload: { meta: { title: "Denied" } },
        })
      ).statusCode,
    ).toBe(status);
  }
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/v1/assets/import",
        headers: { ...admin, "x-csrf-token": "bad" },
        payload: { url },
      })
    ).statusCode,
  ).toBe(403);
  const patched = await app.inject({
    method: "PATCH",
    url: `/v1/assets/${a.id}`,
    headers: admin,
    payload: {
      meta: { title: "Edited", external_id: "reference" },
      passthrough: "free",
    },
  });
  expect(patched.statusCode).toBe(200);
  expect(patched.json()).toMatchObject({
    title: "Edited",
    meta: { external_id: "reference" },
    passthrough: "free",
    generation: 1,
  });
  await app.inject({
    method: "PATCH",
    url: `/v1/assets/${a.id}`,
    headers: admin,
    payload: { meta: { creator_id: "creator" } },
  });
  const loaded = await app.inject({
    url: `/v1/assets/${a.id}`,
    headers: { ...headers(sessions[1]), "x-environment-id": env },
  });
  expect(loaded.json().meta).toEqual({
    title: "Edited",
    external_id: "reference",
    creator_id: "creator",
  });
  expect(loaded.body).not.toContain("secret-test-source");
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `/v1/assets/${a.id}`,
        headers: admin,
      })
    ).statusCode,
  ).toBe(202);
  expect((await send()).statusCode).toBe(410);
  expect(
    (
      await app.inject({
        method: "PATCH",
        url: `/v1/assets/${a.id}`,
        headers: admin,
        payload: { meta: { title: "Revive" } },
      })
    ).statusCode,
  ).toBe(404);
});
it("edits and resets legacy poster selection with viewer and CSRF protection", async () => {
  const id = randomUUID(),
    playback = randomUUID(),
    admin = { ...headers(), "x-environment-id": env },
    reader = { ...headers(sessions[1]), "x-environment-id": env };
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration) VALUES($1,$2,$3,'Poster','poster.mp4','ready','unused',1,20)",
    [id, env, playback],
  );
  const url = `/v1/assets/${id}`;
  expect(
    (
      await app.inject({
        method: "PATCH",
        url,
        headers: admin,
        payload: { thumbnail_time: 0 },
      })
    ).json().thumbnail_time,
  ).toBe(0);
  const descriptor = (
    await app.inject({
      method: "POST",
      url: url + "/playback",
      headers: reader,
    })
  ).json();
  expect(new URL(descriptor.posterUrl).pathname).toContain(
    "/images/thumbnail.jpg",
  );
  expect(new URL(descriptor.storyboardUrl).pathname).toContain(
    "/images/storyboard.json",
  );
  for (const h of [reader, { ...admin, "x-csrf-token": "bad" }])
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: url + "/thumbnail-time",
          headers: h,
        })
      ).statusCode,
    ).toBe(403);
  const reset = await app.inject({
    method: "DELETE",
    url: url + "/thumbnail-time",
    headers: admin,
  });
  expect(reset.statusCode).toBe(200);
  expect(reset.json()).not.toHaveProperty("thumbnail_time");
});
it("manages tracks on legacy assets with session isolation, CSRF and idempotent retries", async () => {
  const asset = randomUUID(),
    otherAsset = randomUUID(),
    foreign = randomUUID(),
    key = randomUUID();
  for (const [id, status] of [
    [asset, "ready"],
    [otherAsset, "processing"],
  ])
    await pool.query(
      "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Tracks fixture','fixture.mp4',$4,$5,1)",
      [id, env, randomUUID(), status, `assets/${id}/source`],
    );
  const admin = {
      ...headers(),
      "x-environment-id": env,
      "idempotency-key": key,
    },
    reader = { ...headers(sessions[1]), "x-environment-id": env };
  const url = `/v1/assets/${asset}/tracks`,
    payload = {
      url: "https://captions.example/es.srt?source-secret",
      type: "text",
      text_type: "subtitles",
      language_code: "es",
      name: "Español",
      closed_captions: true,
    };
  const send = () =>
    app.inject({ method: "POST", url, headers: admin, payload });
  for (const [h, status] of [
    [reader, 403],
    [{ ...admin, "x-csrf-token": "bad" }, 403],
    [{ ...headers(sessions[2]), "x-environment-id": env }, 404],
  ] as const)
    expect(
      (await app.inject({ method: "POST", url, headers: h, payload }))
        .statusCode,
    ).toBe(status);
  const results = await Promise.all([send(), send(), send()]);
  expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201]);
  const track = results[0].json().data;
  expect(new Set(results.map((r) => r.json().data.id)).size).toBe(1);
  expect(results[0].body).not.toContain("source-secret");
  expect(
    (
      await pool.query("SELECT * FROM track_outbox WHERE track_id=$1", [
        track.id,
      ])
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: admin,
        payload: { ...payload, name: "Changed" },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/assets/${otherAsset}/tracks`,
        headers: admin,
        payload,
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: { ...headers(), "x-environment-id": env },
        payload,
      })
    ).statusCode,
  ).toBe(400);
  const list = await app.inject({ url, headers: reader });
  expect(list.json().data[0].id).toBe(track.id);
  expect(list.body).not.toContain("source-secret");
  expect(list.body).not.toContain("source_url");
  for (const [h, status] of [
    [reader, 403],
    [{ ...admin, "x-csrf-token": "bad" }, 403],
  ] as const) {
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `${url}/${track.id}`,
          headers: h,
          payload: { name: "Denied" },
        })
      ).statusCode,
    ).toBe(status);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `${url}/${track.id}`,
          headers: h,
        })
      ).statusCode,
    ).toBe(status);
  }
  expect(
    (
      await app.inject({
        method: "PATCH",
        url: `/v1/assets/${otherAsset}/tracks/${track.id}`,
        headers: admin,
        payload: { name: "Wrong parent" },
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (await app.inject({ url: `/v1/assets/${foreign}/tracks`, headers: admin }))
      .statusCode,
  ).toBe(404);
  expect(
    (
      await app.inject({
        method: "PATCH",
        url: `${url}/${track.id}`,
        headers: admin,
        payload: { name: "Español CC" },
      })
    ).statusCode,
  ).toBe(200);
  await app.inject({
    method: "PATCH",
    url: `${url}/${track.id}`,
    headers: admin,
    payload: { language_code: "es-DO" },
  });
  expect(
    (await app.inject({ url, headers: reader })).json().data[0],
  ).toMatchObject({ name: "Español CC", language_code: "es-DO" });
  await pool.query("UPDATE text_tracks SET status='ready' WHERE id=$1", [
    track.id,
  ]);
  const preview = await app.inject({
    method: "POST",
    url: `/v1/assets/${asset}/playback`,
    headers: reader,
  });
  expect(preview.statusCode).toBe(200);
  expect(preview.json().textTracks[0]).toMatchObject({
    id: track.id,
    name: "Español CC",
  });
  expect(preview.json().textTracks[0].url).toContain(
    "/text/" + track.id + ".vtt?token=",
  );
  for (let i = 0; i < 2; i++)
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `${url}/${track.id}`,
          headers: admin,
        })
      ).statusCode,
    ).toBe(204);
  expect((await send()).statusCode).toBe(410);
  expect((await app.inject({ url, headers: reader })).json().data).toEqual([]);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/assets/${asset}/playback`,
        headers: reader,
      })
    ).json().textTracks,
  ).toEqual([]);
});
it("cannot remove or demote the last administrator", async () => {
  const url = `/dashboard/organizations/${org}/members/${users[0].id}`;
  expect(
    (
      await app.inject({
        method: "PATCH",
        url,
        headers: headers(),
        payload: { role: "viewer" },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (await app.inject({ method: "DELETE", url, headers: headers() }))
      .statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        method: "PATCH",
        url,
        headers: headers(sessions[1]),
        payload: { role: "member" },
      })
    ).statusCode,
  ).toBe(403);
});
it("grants one-time invited membership and cannot reuse or reset existing accounts", async () => {
  const email = `invited-${randomUUID()}@example.test`;
  const response = await app.inject({
    method: "POST",
    url: `/dashboard/organizations/${org}/invitations`,
    headers: headers(),
    payload: { email, role: "member" },
  });
  expect(response.statusCode).toBe(201);
  const token = new URL(response.json().url).hash.slice(1);
  const accept = () =>
    app.inject({
      method: "POST",
      url: "/dashboard/invitations/accept",
      headers: { origin: config.webOrigin },
      payload: { token, name: "Invitado", password },
    });
  const accepted = await accept();
  expect(accepted.statusCode, accepted.body).toBe(200);
  createdUsers.push(
    (await pool.query("SELECT id FROM dashboard_users WHERE email=$1", [email]))
      .rows[0].id,
  );
  expect((await accept()).statusCode).not.toBe(200);
  const member = await login(email);
  expect(
    (
      await app.inject({
        url: `/dashboard/organizations/${org}/members`,
        headers: headers(member),
      })
    ).statusCode,
  ).toBe(200);
  const existing = await app.inject({
    method: "POST",
    url: `/dashboard/organizations/${org}/invitations`,
    headers: headers(),
    payload: { email: users[2].email, role: "viewer" },
  });
  const existingToken = new URL(existing.json().url).hash.slice(1);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/dashboard/invitations/accept",
        headers: { origin: config.webOrigin },
        payload: { token: existingToken, name: "Hacked", password },
      })
    ).statusCode,
  ).toBe(401);
  const proper = await app.inject({
    method: "POST",
    url: "/dashboard/invitations/accept",
    headers: headers(sessions[2]),
    payload: { token: existingToken },
  });
  expect(proper.statusCode, proper.body).toBe(200);
  expect(
    (
      await pool.query("SELECT name FROM dashboard_users WHERE id=$1", [
        users[2].id,
      ])
    ).rows[0].name,
  ).toBe("outsider");
});
it("manages webhooks with session authorization and hides secrets in retrieval", async () => {
  const path = `/dashboard/environments/${env}/webhooks`;
  expect(
    (
      await app.inject({
        method: "POST",
        url: path,
        headers: headers(sessions[1]),
        payload: { address: "https://example.com/events" },
      })
    ).statusCode,
  ).toBe(403);
  const r = await app.inject({
    method: "POST",
    url: path,
    headers: headers(),
    payload: { address: "https://example.com/events" },
  });
  expect(r.statusCode, r.body).toBe(201);
  const w = r.json().data;
  const list = await app.inject({ url: path, headers: headers(sessions[1]) });
  expect(list.statusCode, list.body).toBe(200);
  expect(list.body).not.toContain(w.signing_secret);
  const pause = await app.inject({
    method: "PATCH",
    url: `${path}/${w.id}`,
    headers: headers(),
    payload: { enabled: false },
  });
  expect(pause.statusCode, pause.body).toBe(200);
  expect(
    (
      await app.inject({
        url: `/dashboard/environments/${env}/deliveries`,
        headers: headers(),
      })
    ).statusCode,
  ).toBe(200);
});
it("protects public sharing mutations with viewer roles and CSRF while allowing read-only link inspection", async () => {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Share','share.mp4','ready','unused',1)",
    [id, env, randomUUID()],
  );
  const url = `/v1/assets/${id}/sharing`,
    admin = { ...headers(), "x-environment-id": env },
    reader = { ...headers(sessions[1]), "x-environment-id": env };
  for (const h of [reader, { ...admin, "x-csrf-token": "bad" }])
    expect(
      (await app.inject({ method: "POST", url, headers: h, payload: {} }))
        .statusCode,
    ).toBe(403);
  const created = await app.inject({
    method: "POST",
    url,
    headers: admin,
    payload: {},
  });
  expect(created.statusCode).toBe(201);
  expect((await app.inject({ url, headers: reader })).json().data[0].id).toBe(
    created.json().id,
  );
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: url + "/" + created.json().id,
        headers: reader,
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: url + "/" + created.json().id,
        headers: admin,
      })
    ).statusCode,
  ).toBe(204);
});

it("changing password revokes other sessions and logout revokes the current one", async () => {
  const old = await login(users[0].email),
    newPassword = "Changed test password 456!";
  const r = await app.inject({
    method: "POST",
    url: "/dashboard/password",
    headers: headers(),
    payload: { currentPassword: password, newPassword },
  });
  expect(r.statusCode, r.body).toBe(200);
  expect(
    (await app.inject({ url: "/dashboard/session", headers: headers(old) }))
      .statusCode,
  ).toBe(401);
  const fresh = {
    cookie: String(r.headers["set-cookie"]).split(";")[0],
    csrf: r.json().csrf,
  };
  expect(
    (await app.inject({ url: "/dashboard/session", headers: headers(fresh) }))
      .statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/dashboard/logout",
        headers: headers(fresh),
      })
    ).statusCode,
  ).toBe(204);
  expect(
    (await app.inject({ url: "/dashboard/session", headers: headers(fresh) }))
      .statusCode,
  ).toBe(401);
  const logged = await login(users[0].email, newPassword);
  expect(logged.cookie).toBeTruthy();
});
it("limits repeated credential guessing across processes using PostgreSQL", async () => {
  let status = 0;
  for (let i = 0; i < 22; i++) {
    const r = await app.inject({
      method: "POST",
      url: "/dashboard/login",
      headers: { origin: config.webOrigin },
      payload: { email: users[0].email, password: "incorrect" },
    });
    status = r.statusCode;
  }
  expect(status).toBe(429);
});
