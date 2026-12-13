import { randomUUID } from "node:crypto";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { sendPasswordRecoveryMail } from "../../../../../packages/core/notifications/mail.js";
import { passwordResetToken } from "./password-recovery.js";
import { digest } from "./session.js";

/** One leased delivery. A lost SMTP ACK may resend the same single-use link. */
export async function dispatchPasswordRecoveryMail(): Promise<boolean> {
  if (!config.smtp) return false;
  await pool.query(
    "DELETE FROM dashboard_password_resets WHERE expires_at<now()-interval '24 hours' OR consumed_at<now()-interval '24 hours'",
  );
  const lease = randomUUID();
  const row = (
    await pool.query(
      `WITH candidate AS (
    SELECT id FROM dashboard_password_resets WHERE sent_at IS NULL AND consumed_at IS NULL AND failed_at IS NULL
      AND attempts<5 AND expires_at>clock_timestamp() AND next_attempt_at<=now()
      AND (lease_until IS NULL OR lease_until<now()) ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE dashboard_password_resets r SET lease_id=$1,lease_until=now()+interval '60 seconds',attempts=attempts+1
      FROM candidate c,dashboard_users u WHERE r.id=c.id AND u.id=r.user_id RETURNING r.*,u.email`,
      [lease],
    )
  ).rows[0];
  if (!row) return false;
  const token = passwordResetToken(row.id, row.user_id);
  if (digest(token) !== row.token_hash) {
    await pool.query(
      "UPDATE dashboard_password_resets SET failed_at=now(),lease_until=NULL WHERE id=$1 AND lease_id=$2",
      [row.id, lease],
    );
    return true;
  }
  try {
    const link = new URL("/reset-password", config.webOrigin);
    link.hash = token;
    await sendPasswordRecoveryMail(row.email, link.href);
    await pool.query(
      "UPDATE dashboard_password_resets SET sent_at=now(),lease_until=NULL WHERE id=$1 AND lease_id=$2",
      [row.id, lease],
    );
  } catch {
    // Never log SMTP credentials, addresses, message bodies or recovery tokens.
    await pool.query(
      `UPDATE dashboard_password_resets SET next_attempt_at=now()+make_interval(secs=>$3),
      failed_at=CASE WHEN attempts>=5 THEN now() ELSE NULL END,lease_until=NULL WHERE id=$1 AND lease_id=$2`,
      [row.id, lease, Math.min(300, 60 * 2 ** (row.attempts - 1))],
    );
  }
  return true;
}
export function startPasswordRecoveryMailer() {
  let stopped = false,
    running: Promise<unknown> | null = null;
  const tick = () => {
    if (stopped || running) return;
    running = dispatchPasswordRecoveryMail()
      .catch(() => console.error("Password recovery delivery will retry."))
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(tick, 2000);
  timer.unref();
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
