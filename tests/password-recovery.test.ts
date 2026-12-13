import { beforeAll, afterAll, beforeEach, it, expect } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { SMTPServer } from "smtp-server";
import type { AddressInfo } from "node:net";

const database = "password_recovery_" + randomUUID().replaceAll("-", "");
const previous = { ...process.env };
const user = randomUUID(),
  email = "owner@recovery.example.test";
const oldPassword = "Old recovery password 123!",
  newPassword = "New recovery password 456!";
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  smtp: SMTPServer,
  origin: string,
  hash: string,
  created = false;
let failMail = false;
const messages: { to: string[]; body: string }[] = [];
const headers = () => ({ origin });
const request = (address = email) =>
  app.inject({
    method: "POST",
    url: "/dashboard/password-recovery",
    headers: headers(),
    payload: { email: address },
  });
const reset = (token: string, password = newPassword) =>
  app.inject({
    method: "POST",
    url: "/dashboard/password-recovery/reset",
    headers: headers(),
    payload: { token, newPassword: password },
  });
const login = (password = oldPassword) =>
  app.inject({
    method: "POST",
    url: "/dashboard/login",
    headers: headers(),
    payload: { email, password },
  });
async function dispatch() {
  return (
    await import("../apps/api/src/modules/identity/password-recovery-mailer.js")
  ).dispatchPasswordRecoveryMail();
}
function token() {
  const body = messages
    .at(-1)!
    .body.replace(/=\r?\n/g, "")
    .replace(/=3D/g, "=");
  const match = body.match(
    /http:\/\/127\.0\.0\.1:5178\/reset-password#([a-f0-9-]{36}\.[A-Za-z0-9_-]{43})/,
  );
  expect(
    match,
    "Email contains configured-origin fragment link",
  ).not.toBeNull();
  return match![1];
}
async function issue() {
  expect((await request()).statusCode).toBe(202);
  expect(await dispatch()).toBe(true);
  return token();
}
beforeAll(async () => {
  smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ["AUTH", "STARTTLS"],
    logger: false,
    onData(stream, session, callback) {
      let body = "";
      stream.on("data", (chunk) => (body += chunk.toString()));
      stream.on("end", () => {
        if (failMail) {
          callback(
            Object.assign(new Error("Temporary delivery rejection"), {
              responseCode: 451,
            }),
          );
          return;
        }
        messages.push({
          to: session.envelope.rcptTo.map((x) => x.address),
          body,
        });
        callback();
      });
    },
  });
  await new Promise<void>((resolve) => smtp.listen(0, "127.0.0.1", resolve));
  const port = (smtp.server.address() as AddressInfo).port;
  Object.assign(process.env, {
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: String(port),
    SMTP_FROM: "no-reply@recovery.example.test",
    SMTP_TLS_MODE: "local",
    SMTP_USER: "",
    SMTP_PASSWORD: "",
  });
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
  ).hashPassword(oldPassword);
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
    [user, email, "Recovery tests", hash],
  );
  origin = (await import("../packages/core/infrastructure/config.js")).config
    .webOrigin;
  app = await (await import("../apps/api/src/app.js")).buildApp();
});
beforeEach(async () => {
  messages.length = 0;
  failMail = false;
  await pool.query("DELETE FROM login_attempts");
  await pool.query("DELETE FROM dashboard_sessions");
  await pool.query("UPDATE dashboard_users SET password_hash=$2 WHERE id=$1", [
    user,
    hash,
  ]);
  if (
    (
      await pool.query(
        "SELECT to_regclass('dashboard_password_resets') AS table",
      )
    ).rows[0].table
  )
    await pool.query("DELETE FROM dashboard_password_resets");
});
afterAll(async () => {
  try {
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    if (smtp) await new Promise<void>((resolve) => smtp.close(resolve));
    for (const key of Object.keys(process.env))
      if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});

// Catches missing durable issuance, account enumeration, token exposure and Host-based redirects.
it("queues only known users with generic replies and delivers a hash-only configured-origin link", async () => {
  const yes = await request(email.toUpperCase()),
    no = await request("absent@recovery.example.test");
  expect(yes.statusCode, yes.body).toBe(202);
  expect(no.statusCode).toBe(202);
  expect(yes.json()).toEqual({ accepted: true });
  expect(no.body).toBe(yes.body);
  expect(yes.headers["cache-control"]).toContain("no-store");
  expect(messages).toHaveLength(0);
  expect(await dispatch()).toBe(true);
  expect(messages[0].to).toEqual([email]);
  const value = token();
  const row = (await pool.query("SELECT * FROM dashboard_password_resets"))
    .rows[0];
  expect(row.token_hash).toBe(createHash("sha256").update(value).digest("hex"));
  expect(JSON.stringify(row)).not.toContain(value);
  expect(row.sent_at).not.toBeNull();
  expect(await dispatch()).toBe(false);
  expect((await app.inject("/dashboard/password-recovery")).json()).toEqual({
    available: true,
  });
});
// Catches a reset that changes the password without invalidating older credentials.
it("consumes once, revokes every old session/link and requires login with the new password", async () => {
  const session = await login();
  expect(session.statusCode).toBe(200);
  const cookie = String(session.headers["set-cookie"]).split(";")[0];
  const first = await issue(),
    second = await issue();
  expect(first).not.toBe(second);
  const done = await reset(first);
  expect(done.statusCode, done.body).toBe(204);
  expect(done.headers["set-cookie"]).toContain("Max-Age=0");
  expect(
    (await app.inject({ url: "/dashboard/session", headers: { cookie } }))
      .statusCode,
  ).toBe(401);
  expect((await reset(first)).statusCode).toBe(400);
  expect((await reset(second)).statusCode).toBe(400);
  expect((await login()).statusCode).toBe(401);
  expect((await login(newPassword)).statusCode).toBe(200);
});
// Catches missing expiry/atomic consume and brute-force limits.
it("rejects expired and malformed links without changing the password and permits one concurrent winner", async () => {
  const expired = await issue();
  await pool.query(
    "UPDATE dashboard_password_resets SET expires_at=now()-interval '1 second'",
  );
  const r = await reset(expired);
  expect(r.statusCode).toBe(400);
  expect(r.json().code).toBe("INVALID_RESET");
  expect((await login()).statusCode).toBe(200);
  const fresh = await issue();
  const results = await Promise.all([
    reset(fresh),
    reset(fresh, "Another recovery password 789!"),
  ]);
  expect(results.map((x) => x.statusCode).sort()).toEqual([204, 400]);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM dashboard_password_resets WHERE consumed_at IS NULL",
      )
    ).rows[0].n,
  ).toBe(0);
});
// Catches SMTP failure being mistaken for successful send, duplicate claims, or a freshly minted retry link.
it("retains rejected SMTP delivery and retries the same token after backoff with one lease owner", async () => {
  expect((await request()).statusCode).toBe(202);
  const before = (await pool.query("SELECT * FROM dashboard_password_resets"))
    .rows[0];
  failMail = true;
  expect(await dispatch()).toBe(true);
  expect(messages).toHaveLength(0);
  let row = (await pool.query("SELECT * FROM dashboard_password_resets"))
    .rows[0];
  expect(row.sent_at).toBeNull();
  expect(row.attempts).toBe(1);
  expect(row.next_attempt_at.getTime()).toBeGreaterThan(Date.now());
  expect(await dispatch()).toBe(false);
  failMail = false;
  await pool.query(
    "UPDATE dashboard_password_resets SET next_attempt_at=now()-interval '1 second'",
  );
  expect(
    (await Promise.all([dispatch(), dispatch()])).filter(Boolean),
  ).toHaveLength(1);
  expect(messages).toHaveLength(1);
  expect(createHash("sha256").update(token()).digest("hex")).toBe(
    before.token_hash,
  );
});
// Catches recovery abuse exhausting mail/locking login and invalid Origin side effects.
it("enforces independent account/IP budgets and Origin without revealing suppressed recipients", async () => {
  const invalid = await app.inject({
    method: "POST",
    url: "/dashboard/password-recovery",
    headers: { origin: "https://evil.example" },
    payload: { email },
  });
  expect(invalid.statusCode).toBe(403);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM dashboard_password_resets",
      )
    ).rows[0].n,
  ).toBe(0);
  for (let n = 0; n < 6; n++) expect((await request()).statusCode).toBe(202);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM dashboard_password_resets",
      )
    ).rows[0].n,
  ).toBe(5);
  for (let n = 6; n < 20; n++)
    expect((await request(`absent${n}@recovery.example.test`)).statusCode).toBe(
      202,
    );
  expect((await request()).statusCode).toBe(429);
  expect((await login()).statusCode).toBe(200);
});
// Catches stale reset links remaining valid after an authenticated password change.
it("invalidates pending recovery after authenticated change and forbids cross-origin reset", async () => {
  const value = await issue(),
    session = await login();
  const denied = await app.inject({
    method: "POST",
    url: "/dashboard/password-recovery/reset",
    headers: { origin: "https://evil.example" },
    payload: { token: value, newPassword },
  });
  expect(denied.statusCode).toBe(403);
  const change = await app.inject({
    method: "POST",
    url: "/dashboard/password",
    headers: {
      ...headers(),
      cookie: String(session.headers["set-cookie"]).split(";")[0],
      "x-csrf-token": session.json().csrf,
    },
    payload: { currentPassword: oldPassword, newPassword },
  });
  expect(change.statusCode, change.body).toBe(200);
  expect((await reset(value, "Stolen recovery password!")).statusCode).toBe(
    400,
  );
  expect((await login(newPassword)).statusCode).toBe(200);
});
// Catches a verified old password creating a usable session after reset commits.
it("serializes concurrent old-password login with reset so no obsolete session survives", async () => {
  const value = await issue();
  const [signed, changed] = await Promise.all([login(), reset(value)]);
  expect(changed.statusCode).toBe(204);
  expect([200, 401]).toContain(signed.statusCode);
  if (signed.statusCode === 200)
    expect(
      (
        await app.inject({
          url: "/dashboard/session",
          headers: {
            cookie: String(signed.headers["set-cookie"]).split(";")[0],
          },
        })
      ).statusCode,
    ).toBe(401);
  expect((await login(newPassword)).statusCode).toBe(200);
});
// Catches old leases stranding deliveries and retries continuing after the bounded budget.
it("reclaims expired leases and stops at expiry or the fifth SMTP rejection", async () => {
  await request();
  await pool.query(
    "UPDATE dashboard_password_resets SET lease_id=gen_random_uuid(),lease_until=now()+interval '1 minute'",
  );
  expect(await dispatch()).toBe(false);
  await pool.query(
    "UPDATE dashboard_password_resets SET lease_until=now()-interval '1 second'",
  );
  expect(await dispatch()).toBe(true);
  messages.length = 0;
  await request();
  failMail = true;
  for (let n = 0; n < 5; n++) {
    await pool.query(
      "UPDATE dashboard_password_resets SET next_attempt_at=now()-interval '1 second' WHERE sent_at IS NULL",
    );
    expect(await dispatch()).toBe(true);
  }
  const failed = (
    await pool.query(
      "SELECT * FROM dashboard_password_resets WHERE sent_at IS NULL",
    )
  ).rows[0];
  expect(failed.failed_at).not.toBeNull();
  expect(failed.attempts).toBe(5);
  expect(await dispatch()).toBe(false);
  failMail = false;
  await request();
  await pool.query(
    "UPDATE dashboard_password_resets SET expires_at=now()-interval '25 hours'",
  );
  expect(await dispatch()).toBe(false);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM dashboard_password_resets",
      )
    ).rows[0].n,
  ).toBe(0);
});
// Catches accidentally returning success or exposing SMTP configuration when disabled.
it("declares unconfigured recovery without looking up or mutating accounts", async () => {
  const { config } = await import("../packages/core/infrastructure/config.js"),
    saved = config.smtp;
  config.smtp = null;
  try {
    expect((await app.inject("/dashboard/password-recovery")).json()).toEqual({
      available: false,
    });
    for (const address of [email, "absent@recovery.example.test"]) {
      const response = await request(address);
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain(email);
    }
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM dashboard_password_resets",
        )
      ).rows[0].n,
    ).toBe(0);
    expect(await dispatch()).toBe(false);
  } finally {
    config.smtp = saved;
  }
});
// Catches bad passwords changing state and unrestricted guessing of reset tokens.
it("rejects weak passwords before consumption and limits reset guessing independently", async () => {
  const value = await issue();
  expect((await reset(value, "short")).statusCode).toBe(400);
  expect(
    (await pool.query("SELECT consumed_at FROM dashboard_password_resets"))
      .rows[0].consumed_at,
  ).toBeNull();
  for (let n = 0; n < 20; n++)
    expect((await reset(randomUUID() + "." + "A".repeat(43))).statusCode).toBe(
      400,
    );
  expect((await reset(value)).statusCode).toBe(429);
  expect((await login()).statusCode).toBe(200);
});
// Catches old sent links staying usable across signing-secret rotation.
it("invalidates previous links after signing-key rotation without mailing an unusable retry", async () => {
  const value = await issue();
  await request();
  const { config } = await import("../packages/core/infrastructure/config.js"),
    saved = config.signingSecret;
  config.signingSecret = "Replacement signing key for isolated test only";
  try {
    expect((await reset(value)).statusCode).toBe(400);
    messages.length = 0;
    expect(await dispatch()).toBe(true);
    expect(messages).toHaveLength(0);
    expect(
      (
        await pool.query(
          "SELECT failed_at FROM dashboard_password_resets WHERE sent_at IS NULL",
        )
      ).rows[0].failed_at,
    ).not.toBeNull();
    expect((await login()).statusCode).toBe(200);
  } finally {
    config.signingSecret = saved;
  }
});
it("keeps recovery private across restarts and rejects replay after a successful reset", async () => {
  const queued = await request();
  expect(queued.headers["cache-control"]).toContain("no-store");
  await dispatch();
  const link = token();
  const consumed = await reset(link);
  expect(consumed.statusCode).toBe(204);
  expect(consumed.headers["cache-control"]).toContain("no-store");
  await app.close();
  app = await (await import("../apps/api/src/app.js")).buildApp();
  const replay = await reset(link, oldPassword);
  expect(replay.statusCode).toBe(400);
  expect(replay.body.includes(link)).toBe(false);
  expect((await login(newPassword)).statusCode).toBe(200);
  expect((await login(oldPassword)).statusCode).toBe(401);
});

// Catches pending mail living only in API process memory.
it("delivers pending recovery after API recreation without issuing a second request", async () => {
  await request();
  await app.close();
  app = await (await import("../apps/api/src/app.js")).buildApp();
  expect(await dispatch()).toBe(true);
  expect(messages).toHaveLength(1);
  expect((await reset(token())).statusCode).toBe(204);
});
// Catches generated API clients being told to accept200 when the real recovery contract uses202/204.
it("publishes the real accepted and empty success statuses in generated OpenAPI", async () => {
  const queued = await request();
  expect(queued.statusCode).toBe(202);
  const schema = app.swagger();
  expect(
    schema.paths?.["/dashboard/password-recovery"]?.post?.responses,
  ).toHaveProperty("202");
  await dispatch();
  const done = await reset(token());
  expect(done.statusCode).toBe(204);
  expect(done.body).toBe("");
  expect(
    schema.paths?.["/dashboard/password-recovery/reset"]?.post?.responses,
  ).toHaveProperty("204");
  expect(
    schema.paths?.["/dashboard/password-recovery/reset"]?.post?.responses?.[
      "204"
    ],
  ).not.toHaveProperty("content");
});
