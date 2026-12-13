import { sendServiceMail } from "./mail.js";
import type { NotificationChannelType } from "./notification-channel-secrets.js";
export interface IncidentNotificationEvent {
  id: string;
  type: string;
  created_at: string;
  environment: { id: string };
  data: {
    id: string;
    status: string;
    severity: string;
    name: string;
    measurement: string;
    threshold: number;
    measured_value: number | null;
    started_at: string;
    resolved_at: string | null;
    resolution_reason: string | null;
  };
}
export interface IncidentNotificationMessage {
  channelId: string;
  type: NotificationChannelType;
  destination: string;
  event: IncidentNotificationEvent;
}
export type IncidentNotificationSender = (
  message: IncidentNotificationMessage,
) => Promise<{ status: number | null }>;
export class NotificationDeliveryError extends Error {
  constructor(
    public readonly code:
      | "provider_rejected"
      | "provider_response_limit"
      | "destination_invalid",
    public readonly status: number | null = null,
  ) {
    super(code);
  }
}
async function boundedBody(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 8192) {
        await reader.cancel();
        throw new NotificationDeliveryError(
          "provider_response_limit",
          response.status,
        );
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}
/** Fixed trusted provider hosts, no redirects, and a bounded response/timeout. */
export async function sendIncidentNotification(
  message: IncidentNotificationMessage,
  request: typeof fetch = fetch,
): Promise<{ status: number | null }> {
  const { event, type, destination } = message,
    closed = event.type !== "data.incident.opened";
  const description = `Orilla incident ${closed ? "closed" : "opened"}: ${event.data.name}`;
  const details = `${description}\nEnvironment: ${event.environment.id}\nIncident: ${event.data.id}\nMetric: ${event.data.measurement}\nValue: ${event.data.measured_value ?? "No data"}\nThreshold: ${event.data.threshold}\nStatus: ${event.data.status}\nReason: ${event.data.resolution_reason ?? "Threshold breach"}\n`;
  if (type === "email") {
    await sendServiceMail(
      destination,
      description,
      details,
      `<${event.id}.${message.channelId}@orilla.invalid>`,
    );
    return { status: null };
  }
  let address: string, payload: Record<string, unknown>;
  if (type === "slack") {
    const url = new URL(destination);
    if (
      url.protocol !== "https:" ||
      !["hooks.slack.com", "hooks.slack-gov.com"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      !/^\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+$/.test(
        url.pathname,
      )
    )
      throw new NotificationDeliveryError("destination_invalid");
    address = url.href;
    const plain = details
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    payload = {
      text: plain,
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
    };
  } else {
    if (!/^[A-Za-z0-9]{32}$/.test(destination))
      throw new NotificationDeliveryError("destination_invalid");
    address = "https://events.pagerduty.com/v2/enqueue";
    payload = {
      routing_key: destination,
      dedup_key: `orilla:${event.environment.id}:${event.data.id}`,
      event_action: closed ? "resolve" : "trigger",
      ...(!closed
        ? {
            payload: {
              summary: description.slice(0, 1024),
              source: "orilla:" + event.environment.id,
              severity: event.data.severity === "warning" ? "warning" : "error",
              timestamp: event.created_at,
              custom_details: {
                incident_id: event.data.id,
                measurement: event.data.measurement,
                threshold: event.data.threshold,
                measured_value: event.data.measured_value,
              },
            },
          }
        : {}),
    };
  }
  const result = await request(address, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Orilla-Incident-Notifications/1.0",
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    }),
    text = await boundedBody(result);
  let accepted =
    type === "slack" && result.status === 200 && text.trim() === "ok";
  if (type === "pagerduty" && result.status === 202) {
    try {
      accepted = JSON.parse(text).status === "success";
    } catch {
      accepted = false;
    }
  }
  if (!accepted)
    throw new NotificationDeliveryError("provider_rejected", result.status);
  return { status: result.status };
}
