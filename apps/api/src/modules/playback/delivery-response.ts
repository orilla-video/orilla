import type { FastifyRequest, FastifyReply } from "fastify";
import { Readable } from "node:stream";
import type { Asset } from "../../../../../packages/core/types.js";
import { meterDelivery } from "../../../../../packages/core/usage/delivery-meter.js";
import {
  beginDeliveryReceipt,
  finishDeliveryReceipt,
  discardDeliveryReceipt,
  type DeliveryKind,
  type UsageDatabase,
} from "../../../../../packages/core/usage/usage.js";
import { apiError } from "../../shared/auth.js";

/** Receipts are durable before bytes; finish failure leaves pending coverage. */
export async function sendMeteredMedia(
  req: FastifyRequest,
  reply: FastifyReply,
  asset: Asset,
  payload: string | Buffer | Readable,
  expectedBytes: number,
  kind: DeliveryKind,
  options: {
    objectKey?: string;
    partial?: boolean;
    database?: UsageDatabase;
    authorize?: () => Promise<void>;
  } = {},
) {
  if (req.method === "HEAD") return reply.send();
  const source =
    payload instanceof Readable ? payload : Readable.from([payload]);
  const { database, authorize, ...measurement } = options;
  let sourceFailed = source.errored !== null;
  const earlyError = () => {
    sourceFailed = true;
  };
  source.on("error", earlyError);
  source.once("close", () => source.off("error", earlyError));
  const resetHeaders = () => {
    for (const name of [
      "Content-Length",
      "Content-Range",
      "Content-Type",
      "Content-Disposition",
    ])
      reply.removeHeader(name);
  };
  try {
    await authorize?.();
  } catch (error) {
    source.destroy();
    resetHeaders();
    throw error;
  }
  let id: string | null;
  try {
    id = await beginDeliveryReceipt(
      {
        tenantId: asset.tenant_id,
        assetId: asset.id,
        generation: asset.generation,
      },
      { kind, expectedBytes, durationMs: null, tier: null, ...measurement },
      database,
    );
  } catch {
    source.destroy();
    resetHeaders();
    throw apiError(
      503,
      "usage_unavailable",
      "Delivery could not be prepared. Try again.",
    );
  }
  if (!id) {
    source.destroy();
    resetHeaders();
    throw apiError(404, "not_found", "Video unavailable.");
  }
  try {
    await authorize?.();
  } catch (error) {
    source.destroy();
    resetHeaders();
    await discardDeliveryReceipt(id, database).catch(() => {});
    throw error;
  }
  if (req.raw.aborted || reply.raw.destroyed) {
    source.destroy();
    await finishDeliveryReceipt(
      id,
      {
        outcome: "incomplete",
        expectedBytes,
        observedBytes: 0,
        confirmedBytes: null,
        reason: "client_close",
      },
      database,
    ).catch(() => {});
    return reply.send();
  }
  if (sourceFailed) {
    source.destroy();
    resetHeaders();
    await finishDeliveryReceipt(
      id,
      {
        outcome: "incomplete",
        expectedBytes,
        observedBytes: 0,
        confirmedBytes: null,
        reason: "source_error",
      },
      database,
    ).catch(() => {});
    throw apiError(
      502,
      "source_unavailable",
      "The video could not be read. Try again.",
    );
  }
  source.off("error", earlyError);
  const meter = meterDelivery(
    reply.raw,
    source,
    expectedBytes,
    async (observation) => {
      await finishDeliveryReceipt(id!, observation, database);
    },
  );
  return reply.send(meter.body);
}
