import { beforeAll, afterAll, beforeEach, it, expect } from "vitest";
import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { TOTP } from "otpauth";
const database = "account_mfa_" + randomUUID().replaceAll("-", ""),
  previous = { ...process.env };
const user = randomUUID(),
  other = randomUUID(),
  org = randomUUID(),
  email = "owner@mfa.example.test";
const password = "Original MFA password 123!",
  newPassword = "Replacement MFA password 456!";
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  origin: string,
  hash: string,
  created = false,
  current: Session;
type Session = { cookie: string; csrf: string };
const headers = (s = current) => ({
  origin,
  cookie: s.cookie,
  "x-csrf-token": s.csrf,
});
const post = (path: string, body: Record<string, unknown>, s = current) =>
  app.inject({
    method: "POST",
    url: "/dashboard" + path,
    headers: headers(s),
    payload: body,
  });
const get = () => app.inject({ url: "/dashboard/mfa", headers: headers() });
const code = (secret: string, delta = 0) =>
  new TOTP({ secret, algorithm: "SHA1", digits: 6, period: 30 }).generate({
    timestamp: (Math.floor(Date.now() / 30_000) + delta) * 30_000,
  });
const begin = (pass = password) =>
  app.inject({
    method: "POST",
    url: "/dashboard/login",
    headers: { origin },
    payload: { email, password: pass },
  });
const verify = (challenge: string, value: string) =>
  app.inject({
    method: "POST",
    url: "/dashboard/login/mfa",
    headers: { origin },
    payload: { challenge, code: value },
  });
async function session(id = user) {
  const token = randomBytes(32).toString("base64url");
  const { digest, csrfFor } = await import(
    "../apps/api/src/modules/identity/session.js"
  );
  const csrf = csrfFor(token);
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [digest(token), id, digest(csrf)],
  );
  return { cookie: "orilla_session=" + token, csrf };
}
function adopt(r: any) {
  current = {
    cookie: String(r.headers["set-cookie"]).split(";")[0],
    csrf: r.json().csrf,
  };
}
async function enrollment() {
  const r = await post("/mfa/enrollment", { password });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as {
    id: string;
    secret: string;
    uri: string;
    qr_data_url: string;
    expires_at: string;
  };
}
async function enable() {
  const e = await enrollment();
  const r = await post("/mfa/enrollment/confirm", {
    id: e.id,
    code: code(e.secret),
  });
  expect(r.statusCode, r.body).toBe(200);
  adopt(r);
  return { ...e, codes: r.json().recovery_codes as string[] };
}
async function challenge(pass = password) {
  const r = await begin(pass);
  expect(r.statusCode, r.body).toBe(202);
  expect(r.headers["set-cookie"]).toBeUndefined();
  expect(r.json().csrf).toBeUndefined();
  expect(r.json().user).toBeUndefined();
  expect(r.json().mfa_required).toBe(true);
  return r.json().challenge as string;
}
beforeAll(async () => {
  process.env.MFA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const local = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  admin = new Pool({
    connectionString: previous.DATABASE_URL ?? local.DATABASE_URL,
    max: 1,
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(previous.DATABASE_URL ?? local.DATABASE_URL);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  hash = await (
    await import("../packages/core/identity/passwords.js")
  ).hashPassword(password);
  for (const [id, address] of [
    [user, email],
    [other, "other@mfa.example.test"],
  ])
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
      [id, address, "MFA tests", hash],
    );
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'MFA tests')",
    [org],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",
    [org, other],
  );
  origin = (await import("../packages/core/infrastructure/config.js")).config
    .webOrigin;
  app = await (await import("../apps/api/src/app.js")).buildApp();
});
beforeEach(async () => {
  await pool.query("DELETE FROM login_attempts");
  await pool.query("DELETE FROM dashboard_sessions");
  await pool.query("DELETE FROM dashboard_password_resets");
  await pool.query("DELETE FROM invitations");
  await pool.query("DELETE FROM memberships WHERE user_id=$1", [user]);
  await pool.query("UPDATE dashboard_users SET password_hash=$2 WHERE id=$1", [
    user,
    hash,
  ]);
  for (const table of [
    "dashboard_mfa_challenges",
    "dashboard_mfa_enrollments",
    "dashboard_mfa_recovery_codes",
    "dashboard_mfa",
  ])
    if (
      (await pool.query("SELECT to_regclass($1) AS table", [table])).rows[0]
        .table
    )
      await pool.query("DELETE FROM " + table);
  current = await session();
});
afterAll(async () => {
  try {
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    for (const key of Object.keys(process.env))
      if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});
// Catches a missing per-account boundary or a secret-bearing status response.
it("exposes private own MFA status and requires session, Origin, CSRF and password to enroll", async () => {
  const r = await get();
  expect(r.statusCode, r.body).toBe(200);
  expect(r.json()).toEqual({
    enabled: false,
    available: true,
    recovery_codes_remaining: 0,
  });
  expect(r.headers["cache-control"]).toContain("no-store");
  expect((await app.inject("/dashboard/mfa")).statusCode).toBe(401);
  expect(
    (await post("/mfa/enrollment", { password: "Wrong password 123!" }))
      .statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/dashboard/mfa/enrollment",
        headers: { ...headers(), origin: "https://evil.example" },
        payload: { password },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/dashboard/mfa/enrollment",
        headers: { origin, cookie: current.cookie },
        payload: { password },
      })
    ).statusCode,
  ).toBe(403);
});
// Catches plaintext storage, activation without OTP or the wrong provisioning/QR contract.
it("encrypts pending secrets and activates only a confirmed standard TOTP with one-time recovery codes", async () => {
  const before = current,
    e = await enrollment();
  expect(e.uri).toContain("otpauth://totp/");
  expect(e.uri).toContain("secret=" + e.secret);
  expect(e.qr_data_url).toMatch(/^data:image\/png;base64,/);
  expect(
    Buffer.from(e.qr_data_url.split(",")[1], "base64").subarray(0, 8),
  ).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect((await get()).json().enabled).toBe(false);
  const pending = (await pool.query("SELECT * FROM dashboard_mfa_enrollments"))
    .rows[0];
  expect(JSON.stringify(pending)).not.toContain(e.secret);
  expect(
    (await post("/mfa/enrollment/confirm", { id: e.id, code: "bad-code" }))
      .statusCode,
  ).toBe(400);
  const r = await post("/mfa/enrollment/confirm", {
    id: e.id,
    code: code(e.secret),
  });
  expect(r.statusCode, r.body).toBe(200);
  const codes = r.json().recovery_codes;
  expect(codes).toHaveLength(10);
  expect(new Set(codes).size).toBe(10);
  for (const c of codes) expect(c).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{8}){3}$/);
  adopt(r);
  expect((await get()).json()).toMatchObject({
    enabled: true,
    recovery_codes_remaining: 10,
  });
  expect(
    (await app.inject({ url: "/dashboard/session", headers: headers(before) }))
      .statusCode,
  ).toBe(401);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM dashboard_mfa_recovery_codes",
      )
    ).rows[0].n,
  ).toBe(10);
  const stored = JSON.stringify(
    (await pool.query("SELECT * FROM dashboard_mfa")).rows,
  );
  expect(stored).not.toContain(e.secret);
  expect(
    JSON.stringify(
      (await pool.query("SELECT * FROM dashboard_mfa_recovery_codes")).rows,
    ),
  ).not.toContain(codes[0]);
  expect(
    (await post("/mfa/enrollment/confirm", { id: e.id, code: code(e.secret) }))
      .statusCode,
  ).toBe(400);
});
// Catches password-only sessions, reused TOTP counters and challenge reuse.
it("gates password login on MFA, accepts a fresh TOTP once and consumes its challenge", async () => {
  const e = await enable(),
    c = await challenge(),
    value = code(e.secret, 1);
  const r = await verify(c, value);
  expect(r.statusCode, r.body).toBe(200);
  expect(r.json().user.email).toBe(email);
  expect((await verify(c, value)).statusCode).toBe(401);
  expect((await verify(await challenge(), value)).statusCode).toBe(401);
  expect((await begin("wrong")).statusCode).toBe(401);
});
// Catches concurrent recovery reuse and cross-account code acceptance.
it("consumes recovery codes atomically across competing challenges without disabling MFA", async () => {
  const e = await enable(),
    a = await challenge(),
    b = await challenge();
  const results = await Promise.all([
    verify(a, e.codes[0]),
    verify(b, e.codes[0]),
  ]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401]);
  expect((await get()).json()).toMatchObject({
    enabled: true,
    recovery_codes_remaining: 9,
  });
  const random = Array.from({ length: 4 }, () =>
    randomBytes(4).toString("hex"),
  ).join("-");
  expect((await verify(await challenge(), random)).statusCode).toBe(401);
});
// Catches rollback of failed attempts, expired links and unbounded challenge guessing.
it("expires enrollment/challenges and commits five failed attempts before refusing valid proof", async () => {
  const e = await enrollment();
  for (let n = 0; n < 5; n++)
    expect(
      (await post("/mfa/enrollment/confirm", { id: e.id, code: "bad-code" }))
        .statusCode,
    ).toBe(400);
  expect(
    (await post("/mfa/enrollment/confirm", { id: e.id, code: code(e.secret) }))
      .statusCode,
  ).toBe(400);
  const expired = await enrollment();
  await pool.query(
    "UPDATE dashboard_mfa_enrollments SET expires_at=now()-interval '1 second'",
  );
  expect(
    (
      await post("/mfa/enrollment/confirm", {
        id: expired.id,
        code: code(expired.secret),
      })
    ).statusCode,
  ).toBe(400);
  const active = await enable(),
    c = await challenge();
  for (let n = 0; n < 5; n++)
    expect((await verify(c, "bad-code")).statusCode).toBe(401);
  expect((await verify(c, active.codes[0])).statusCode).toBe(401);
  const c2 = await challenge();
  await pool.query(
    "UPDATE dashboard_mfa_challenges SET expires_at=now()-interval '1 second'",
  );
  expect((await verify(c2, active.codes[0])).statusCode).toBe(401);
  expect((await get()).json().recovery_codes_remaining).toBe(10);
});
// Catches one browser cancelling another setup, or proof accepted after the setup was replaced.
it("fences replacement/cancel by enrollment identity and cannot enroll another user", async () => {
  const first = await enrollment(),
    second = await enrollment();
  expect(
    (
      await post("/mfa/enrollment/confirm", {
        id: first.id,
        code: code(first.secret),
      })
    ).statusCode,
  ).toBe(400);
  const foreign = await session(other);
  expect(
    (
      await post(
        "/mfa/enrollment/confirm",
        { id: second.id, code: code(second.secret) },
        foreign,
      )
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: "/dashboard/mfa/enrollment/" + first.id,
        headers: headers(),
      })
    ).statusCode,
  ).toBe(204);
  expect(
    (
      await post("/mfa/enrollment/confirm", {
        id: second.id,
        code: code(second.secret),
      })
    ).statusCode,
  ).toBe(200);
});
// Catches an attacker using only a session to remove MFA or rotate away all recovery codes.
it("reauthenticates rotation and disable, invalidates previous codes/challenges and revokes other sessions", async () => {
  const e = await enable(),
    old = current,
    c = await challenge();
  expect(
    (await post("/mfa/recovery-codes", { password: "wrong", code: e.codes[0] }))
      .statusCode,
  ).toBe(403);
  const rotate = await post("/mfa/recovery-codes", {
    password,
    code: e.codes[0],
  });
  expect(rotate.statusCode, rotate.body).toBe(200);
  const codes = rotate.json().recovery_codes;
  adopt(rotate);
  expect(codes).toHaveLength(10);
  expect(codes).not.toContain(e.codes[1]);
  expect(
    (await app.inject({ url: "/dashboard/session", headers: headers(old) }))
      .statusCode,
  ).toBe(401);
  expect((await verify(c, e.codes[1])).statusCode).toBe(401);
  expect((await verify(await challenge(), e.codes[1])).statusCode).toBe(401);
  const disabled = await app.inject({
    method: "DELETE",
    url: "/dashboard/mfa",
    headers: headers(),
    payload: { password, code: codes[0] },
  });
  expect(disabled.statusCode, disabled.body).toBe(200);
  adopt(disabled);
  expect((await get()).json().enabled).toBe(false);
  expect((await begin()).statusCode).toBe(200);
});
// Catches missing encryption configuration silently bypassing a previously enabled factor.
it("keeps recovery-code access when the encryption key is missing and fails closed for TOTP", async () => {
  const e = await enable();
  const { config } = await import("../packages/core/infrastructure/config.js"),
    saved = config.mfaEncryptionKey;
  config.mfaEncryptionKey = "";
  try {
    expect((await get()).json()).toMatchObject({
      enabled: true,
      available: false,
    });
    expect(
      (await verify(await challenge(), code(e.secret, 1))).statusCode,
    ).toBe(503);
    expect((await verify(await challenge(), e.codes[0])).statusCode).toBe(200);
  } finally {
    config.mfaEncryptionKey = saved;
  }
});
// Catches password recovery being a second-factor bypass or leaving usable pre-change challenges.
it("preserves active MFA and invalidates challenge/setup on authenticated password change", async () => {
  const e = await enable(),
    c = await challenge();
  const change = await post("/password", {
    currentPassword: password,
    newPassword,
  });
  expect(change.statusCode).toBe(200);
  adopt(change);
  expect((await get()).json().enabled).toBe(true);
  expect((await verify(c, e.codes[0])).statusCode).toBe(401);
  expect((await begin()).statusCode).toBe(401);
  expect(
    (await verify(await challenge(newPassword), e.codes[0])).statusCode,
  ).toBe(200);
});
// Catches email recovery clearing active MFA or authenticating the user automatically.
it("requires MFA after a password reset and rejects old challenge snapshots", async () => {
  const e = await enable(),
    c = await challenge(),
    id = randomUUID();
  const { passwordResetToken } = await import(
    "../apps/api/src/modules/identity/password-recovery.js"
  );
  const value = passwordResetToken(id, user);
  await pool.query(
    "INSERT INTO dashboard_password_resets(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '30 minutes')",
    [id, user, createHash("sha256").update(value).digest("hex")],
  );
  const result = await post("/password-recovery/reset", {
    token: value,
    newPassword,
  });
  expect(result.statusCode).toBe(204);
  expect((await verify(c, e.codes[0])).statusCode).toBe(401);
  expect(
    (await verify(await challenge(newPassword), e.codes[0])).statusCode,
  ).toBe(200);
});
// Catches routes accidentally accepting hostile origins and maintenance proof brute force.
it("limits verification independently and checks Origin before consuming valid recovery proof", async () => {
  const e = await enable(),
    c = await challenge();
  const denied = await app.inject({
    method: "POST",
    url: "/dashboard/login/mfa",
    headers: { origin: "https://evil.example" },
    payload: { challenge: c, code: e.codes[0] },
  });
  expect(denied.statusCode).toBe(403);
  for (let n = 0; n < 20; n++)
    expect(
      (await verify(randomBytes(32).toString("base64url"), "bad-code"))
        .statusCode,
    ).toBe(401);
  expect((await verify(c, e.codes[0])).statusCode).toBe(429);
});
// Catches invitation acceptance minting a session from a pre-MFA cookie revoked while waiting on organization state.
it("rechecks an existing invitation session under the user lock after MFA invalidates it", async () => {
  const token = randomBytes(32).toString("base64url");
  await pool.query(
    "INSERT INTO invitations(id,organization_id,email,role,token_hash,expires_at,created_by) VALUES($1,$2,$3,'viewer',$4,now()+interval '1 hour',$5)",
    [
      randomUUID(),
      org,
      email,
      createHash("sha256").update(token).digest("hex"),
      other,
    ],
  );
  const blocker = await pool.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [
    org,
  ]);
  const pending = post("/invitations/accept", { token });
  try {
    await expect
      .poll(
        async () =>
          Boolean(
            (
              await pool.query(
                "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT id FROM organizations%') AS blocked",
              )
            ).rows[0].blocked,
          ),
        { timeout: 2500, interval: 10 },
      )
      .toBe(true);
    await enable();
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  const response = await pending;
  expect(response.statusCode, response.body).toBe(401);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM memberships WHERE organization_id=$1 AND user_id=$2",
        [org, user],
      )
    ).rows[0].n,
  ).toBe(0);
});
// Catches corrupted or foreign-bound ciphertext becoming accepted TOTP material.
it("fails closed for altered encrypted secrets without burning recovery access", async () => {
  const e = await enable();
  await pool.query(
    "UPDATE dashboard_mfa SET secret_ciphertext=secret_ciphertext||'changed' WHERE user_id=$1",
    [user],
  );
  expect((await verify(await challenge(), code(e.secret, 1))).statusCode).toBe(
    503,
  );
  expect((await verify(await challenge(), e.codes[0])).statusCode).toBe(200);
});
// Catches a disabled setup creating state, or TOTP validation accepting arbitrary distant counters.
it("disables new enrollment without a key and rejects out-of-window TOTP", async () => {
  const { config } = await import("../packages/core/infrastructure/config.js"),
    saved = config.mfaEncryptionKey;
  config.mfaEncryptionKey = "";
  try {
    expect((await get()).json()).toMatchObject({
      enabled: false,
      available: false,
    });
    expect((await post("/mfa/enrollment", { password })).statusCode).toBe(503);
  } finally {
    config.mfaEncryptionKey = saved;
  }
  const e = await enable();
  expect((await verify(await challenge(), code(e.secret, 5))).statusCode).toBe(
    401,
  );
  expect((await verify(await challenge(), e.codes[0])).statusCode).toBe(200);
});
// Catches a pre-factor session finishing password change after activation/rotation revoked it.
it.each(["activate", "rotate"] as const)(
  "rechecks password-change session after queued MFA %s revocation",
  async (action) => {
    const setup: Awaited<ReturnType<typeof enrollment>> & { codes?: string[] } =
      action === "activate" ? await enrollment() : await enable();
    const before = current;
    const blocker = await pool.connect();
    await blocker.query("BEGIN");
    await blocker.query(
      "SELECT id FROM dashboard_users WHERE id=$1 FOR UPDATE",
      [user],
    );
    const factorChange =
      action === "activate"
        ? post("/mfa/enrollment/confirm", {
            id: setup.id,
            code: code(setup.secret),
          })
        : post("/mfa/recovery-codes", { password, code: setup.codes![0] });
    let passwordChange: ReturnType<typeof post> | undefined;
    const waitForLock = async (prefix: string) =>
      expect
        .poll(
          async () =>
            Boolean(
              (
                await pool.query(
                  "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE $1) AS blocked",
                  [prefix + "%FOR UPDATE"],
                )
              ).rows[0].blocked,
            ),
          { timeout: 3000, interval: 10 },
        )
        .toBe(true);
    try {
      await waitForLock("SELECT * FROM dashboard_users");
      passwordChange = post("/password", {
        currentPassword: password,
        newPassword,
      });
      await waitForLock("SELECT password_hash FROM dashboard_users");
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    const changed = await factorChange;
    expect(changed.statusCode).toBe(200);
    const denied = await passwordChange!;
    expect(denied.statusCode).toBe(401);
    adopt(changed);
    expect(
      (
        await app.inject({
          url: "/dashboard/session",
          headers: headers(before),
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ url: "/dashboard/session", headers: headers() }))
        .statusCode,
    ).toBe(200);
    expect((await begin(newPassword)).statusCode).toBe(401);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM dashboard_sessions WHERE user_id=$1",
          [user],
        )
      ).rows[0].n,
    ).toBe(1);
  },
);
