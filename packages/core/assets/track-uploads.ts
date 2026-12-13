import {
  AbortMultipartUploadCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
} from "@aws-sdk/client-s3";
import { pool, transaction } from "../infrastructure/db.js";
import { s3Cleanup as s3 } from "../infrastructure/storage.js";
import { config } from "../infrastructure/config.js";
import type { Upload } from "../types.js";
import {
  multipartCleanupJournal,
  type MultipartCleanupJournal,
} from "./upload-cleanup-ledger.js";

function multipartCleanupSignal(caller?: AbortSignal) {
  const deadline = AbortSignal.timeout(10000);
  return caller ? AbortSignal.any([deadline, caller]) : deadline;
}

/** Bounded exact-key discovery also recovers a lost CreateMultipartUpload receipt. */
export async function abortUploadMultipart(
  upload: Pick<Upload, "object_key" | "s3_id">,
  callerSignal?: AbortSignal,
  journal?: MultipartCleanupJournal,
) {
  const signal = multipartCleanupSignal(callerSignal);
  let requests = 0;
  const options = () => {
    signal.throwIfAborted();
    if (++requests > 100)
      throw Error("Multipart cleanup request budget exhausted.");
    return { abortSignal: signal };
  };
  const abort = async (id: string) => {
    try {
      await s3.send(
        new AbortMultipartUploadCommand({
          Bucket: config.bucket,
          Key: upload.object_key,
          UploadId: id,
        }),
        options(),
      );
      signal.throwIfAborted();
    } catch (error) {
      if ((error as { name?: string }).name !== "NoSuchUpload") throw error;
    }
    // In-flight part writes can outlive a successful abort. Do not certify
    // cleanup from the abort acknowledgement or upload listing alone.
    try {
      const parts = await s3.send(
        new ListPartsCommand({
          Bucket: config.bucket,
          Key: upload.object_key,
          UploadId: id,
          MaxParts: 1,
        }),
        options(),
      );
      signal.throwIfAborted();
      if (parts.Parts?.length || parts.IsTruncated !== false)
        throw Error("Multipart cleanup parts remain or could not be verified.");
    } catch (error) {
      if ((error as { name?: string }).name !== "NoSuchUpload") throw error;
    }
    await journal?.verified(id);
  };
  const failedIds = new Set<string>();
  let failure: unknown;
  const attempt = async (id: string) => {
    try {
      await abort(id);
    } catch (error) {
      if (!journal || signal.aborted || requests > 100) throw error;
      await journal.failed(id);
      failedIds.add(id);
      failure ??= error;
    }
  };
  for (const id of journal?.knownIds ?? (upload.s3_id ? [upload.s3_id] : []))
    await attempt(id);
  let keyMarker: string | undefined, uploadMarker: string | undefined;
  for (;;) {
    const page = await s3.send(
      new ListMultipartUploadsCommand({
        Bucket: config.bucket,
        Prefix: upload.object_key,
        KeyMarker: keyMarker,
        UploadIdMarker: uploadMarker,
        MaxUploads: 20,
      }),
      options(),
    );
    signal.throwIfAborted();
    const exact =
      page.Uploads?.filter((item) => item.Key === upload.object_key) ?? [];
    if (exact.length) {
      // Persist the entire observed page before its first destructive request.
      // An abort can hide an ID while a lost response or part write remains.
      const pending = exact.filter((item) => !failedIds.has(item.UploadId!));
      await journal?.retain(
        pending.flatMap((item) => (item.UploadId ? [item.UploadId] : [])),
      );
      if (exact.some((item) => !item.UploadId))
        throw Error("Incomplete multipart cleanup observation.");
      if (pending.length) {
        for (const item of pending) await attempt(item.UploadId!);
        // Deletion may invalidate offsets, including an ambiguously failed abort.
        keyMarker = uploadMarker = undefined;
        continue;
      }
      // A page containing only failed IDs made no further remote mutations.
      // Follow its continuation so one stubborn ID cannot hide later pages.
    }
    if (!page.IsTruncated) {
      if (failedIds.size) throw failure;
      return;
    }
    if (
      !page.NextKeyMarker ||
      (page.NextKeyMarker === keyMarker &&
        page.NextUploadIdMarker === uploadMarker)
    )
      throw Error("Incomplete multipart cleanup continuation.");
    keyMarker = page.NextKeyMarker;
    uploadMarker = page.NextUploadIdMarker;
  }
}

/** Durable production path; raw abortUploadMultipart also supports owned probes. */
export async function abortStoredUploadMultipart(
  upload: Pick<Upload, "id" | "object_key" | "s3_id">,
  callerSignal?: AbortSignal,
) {
  const signal = multipartCleanupSignal(callerSignal);
  const journal = await multipartCleanupJournal(upload, signal);
  await abortUploadMultipart(upload, signal, journal);
}

/** Attempt independent sessions without losing the next pass's unvisited turns. */
export async function abortStoredUploadsMultipart(
  uploads: readonly Pick<Upload, "id" | "object_key" | "s3_id">[],
  signal = AbortSignal.timeout(10000),
) {
  let failed = false,
    failure: unknown;
  for (const upload of uploads) {
    signal.throwIfAborted();
    try {
      await abortStoredUploadMultipart(upload, signal);
    } catch (error) {
      if (!failed) failure = error;
      failed = true;
    } finally {
      // This records an attempted cleanup, not verified physical reclamation.
      // Commit even on cancellation so the same slow first session cannot starve
      // its siblings on every retry. Never change a cleanup claim or receipt.
      try {
        await transaction(async (db) => {
          await db.query("SET LOCAL statement_timeout='2000ms'");
          await db.query("SET LOCAL lock_timeout='250ms'");
          await db.query(
            "UPDATE uploads SET checked_at=clock_timestamp() WHERE id=$1 AND object_key=$2",
            [upload.id, upload.object_key],
          );
        });
      } catch (error) {
        // A row lock must not prevent independent sessions from being attempted.
        // Keep the group pending when its progress checkpoint could not commit.
        if (!failed) failure = error;
        failed = true;
      }
    }
    signal.throwIfAborted();
  }
  if (failed) throw failure;
}
/** Discover ambiguous creates as well as known multipart IDs; exact key scope only. */
export async function abortTrackMultipart(
  trackId: string,
  signal = AbortSignal.timeout(10000),
) {
  const sessions = (
    await pool.query(
      "SELECT id,object_key,COALESCE(cleanup_s3_id,s3_id) AS s3_id FROM uploads WHERE track_id=$1 ORDER BY checked_at,id",
      [trackId],
    )
  ).rows;
  await abortStoredUploadsMultipart(sessions, signal);
}
