import type { ServerResponse } from "node:http";
import { Readable, Transform, pipeline } from "node:stream";

export interface DeliveryObservation {
  outcome: "complete" | "incomplete";
  expectedBytes: number;
  observedBytes: number;
  confirmedBytes: number | null;
  reason:
    | "client_close"
    | "source_error"
    | "length_mismatch"
    | "response_status"
    | null;
}

/** Observes this response body; durable pending-receipt creation belongs to the caller. */
export function meterDelivery(
  response: ServerResponse,
  source: Readable,
  expectedBytes: number,
  record: (observation: DeliveryObservation) => Promise<void>,
): { body: Readable; settled: Promise<"recorded" | "pending"> } {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0)
    throw new RangeError("Invalid delivery response length.");
  let observedBytes = 0,
    finalized = false;
  let resolveSettled!: (status: "recorded" | "pending") => void;
  const settled = new Promise<"recorded" | "pending">((resolve) => {
    resolveSettled = resolve;
  });
  const body = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      observedBytes += chunk.byteLength;
      callback(null, chunk);
    },
  });

  function finalize(reason: DeliveryObservation["reason"]) {
    if (finalized) return;
    finalized = true;
    response.off("finish", onFinish);
    response.off("close", onClose);
    source.off("error", onSourceError);
    const observation: DeliveryObservation = {
      outcome: reason === null ? "complete" : "incomplete",
      expectedBytes,
      observedBytes,
      confirmedBytes: reason === null ? observedBytes : null,
      reason,
    };
    // Streaming must not fail or create an unhandled rejection after a lost DB write.
    // A durable caller retains its pending receipt when this result is 'pending'.
    void Promise.resolve()
      .then(() => record(observation))
      .then(
        () => resolveSettled("recorded"),
        () => resolveSettled("pending"),
      );
  }
  function onFinish() {
    finalize(
      response.statusCode !== 200 && response.statusCode !== 206
        ? "response_status"
        : observedBytes !== expectedBytes
          ? "length_mismatch"
          : null,
    );
  }
  function onClose() {
    if (response.writableFinished) return;
    finalize("client_close");
    body.destroy();
    source.destroy();
  }
  function onSourceError() {
    finalize("source_error");
  }
  response.once("finish", onFinish);
  response.once("close", onClose);
  source.once("error", onSourceError);
  pipeline(source, body, (error) => {
    if (error) finalize("source_error");
  });
  return { body, settled };
}
