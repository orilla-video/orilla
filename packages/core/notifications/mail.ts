import nodemailer from "nodemailer";
import { config } from "../infrastructure/config.js";

/** Server-owned message only: no user-provided headers, attachments or remote content. */
export async function sendServiceMail(
  recipient: string,
  subject: string,
  text: string,
  messageId?: string,
) {
  const smtp = config.smtp;
  if (!smtp) throw new Error("Email recovery is unavailable.");
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.mode === "tls",
    requireTLS: smtp.mode === "starttls",
    ignoreTLS: smtp.mode === "local",
    ...(smtp.user ? { auth: { user: smtp.user, pass: smtp.password } } : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
    debug: false,
  });
  try {
    const result = await transport.sendMail({
      from: smtp.from,
      to: recipient,
      subject,
      text,
      ...(messageId ? { messageId } : {}),
    });
    if (!result.accepted?.length)
      throw new Error("SMTP did not accept delivery.");
  } finally {
    transport.close();
  }
}
export async function sendPasswordRecoveryMail(
  recipient: string,
  link: string,
) {
  return sendServiceMail(
    recipient,
    "Reset your Orilla password",
    `We received a request to reset your Orilla password.\n\nOpen this link to choose a new password:\n${link}\n\nThe link expires 30 minutes after the request and can only be used once. If you did not request this, ignore this email. Your password and sessions will stay the same until the reset is complete.\n`,
  );
}
