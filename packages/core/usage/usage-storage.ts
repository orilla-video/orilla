import {
  HeadObjectCommand,
  ListObjectsV2Command,
  type S3Client,
} from "@aws-sdk/client-s3";
import { s3 } from "../infrastructure/storage.js";
import { config } from "../infrastructure/config.js";
export { USAGE_STORAGE_QUEUE } from "../infrastructure/queue-names.js";

export interface StorageScan {
  objects?: { key: string; bytes: string }[];
  status: "complete" | "partial" | "error";
  bytes: string | null;
  observedBytes: string;
  objectCount: number;
  pages: number;
  startedAt: string;
  finishedAt: string;
  error: "scan_limit" | "storage_unavailable" | null;
}
interface ScanOptions {
  captureObjects?: boolean;
  client?: S3Client;
  bucket?: string;
  signal?: AbortSignal;
  pageSize?: number;
  maxPages?: number;
  maxObjects?: number;
}

/** A bounded paged observation, not an atomic S3 snapshot or a source-size estimate. */
export async function scanUsageStorage(
  inputPrefixes: string[],
  sourceKeys: string[],
  options: ScanOptions = {},
): Promise<StorageScan> {
  const pageSize = options.pageSize ?? 1000,
    maxPages = options.maxPages ?? 50,
    maxObjects = options.maxObjects ?? 50000;
  if (
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 1000 ||
    !Number.isInteger(maxPages) ||
    maxPages < 1 ||
    maxPages > 50 ||
    !Number.isInteger(maxObjects) ||
    maxObjects < 1 ||
    maxObjects > 50000 ||
    !inputPrefixes.length ||
    inputPrefixes.length > 100 ||
    sourceKeys.length > 100 ||
    inputPrefixes.some((prefix) => !prefix || !prefix.endsWith("/")) ||
    sourceKeys.some((key) => !key)
  )
    throw new RangeError("Invalid storage scan bounds.");
  const prefixes: string[] = [];
  for (const prefix of [...new Set(inputPrefixes)].sort(
    (a, b) => a.length - b.length,
  ))
    if (!prefixes.some((parent) => prefix.startsWith(parent)))
      prefixes.push(prefix);
  const client = options.client ?? s3,
    bucket = options.bucket ?? config.bucket;
  const signal = AbortSignal.any([
    AbortSignal.timeout(60000),
    ...(options.signal ? [options.signal] : []),
  ]);
  const startedAt = new Date().toISOString(),
    seen = new Set<string>();
  const objects = options.captureObjects
    ? new Map<string, string>()
    : undefined;
  let bytes = 0n,
    pages = 0;
  const result = (
    status: StorageScan["status"],
    error: StorageScan["error"],
  ): StorageScan => ({
    ...(objects && status === "complete"
      ? { objects: [...objects].map(([key, bytes]) => ({ key, bytes })) }
      : {}),
    status,
    bytes: status === "complete" ? String(bytes) : null,
    observedBytes: String(bytes),
    objectCount: seen.size,
    pages,
    startedAt,
    finishedAt: new Date().toISOString(),
    error,
  });
  function count(key: string, size: number | undefined) {
    if (seen.has(key)) {
      if (objects && objects.get(key) !== String(size))
        throw new Error("Stored object changed during capture.");
      return true;
    }
    if (seen.size >= maxObjects) return false;
    if (size === undefined || !Number.isSafeInteger(size) || size < 0)
      throw new Error("Invalid stored object length.");
    seen.add(key);
    objects?.set(key, String(size));
    bytes += BigInt(size);
    return true;
  }
  try {
    for (const prefix of prefixes) {
      let cursor: string | undefined;
      const cursors = new Set<string>();
      do {
        if (pages >= maxPages) return result("partial", "scan_limit");
        signal.throwIfAborted();
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            MaxKeys: pageSize,
            ContinuationToken: cursor,
          }),
          { abortSignal: signal },
        );
        pages++;
        if (
          objects &&
          (typeof page.IsTruncated !== "boolean" ||
            page.CommonPrefixes?.length ||
            (page.Contents?.length ?? 0) > pageSize ||
            (page.KeyCount !== undefined &&
              page.KeyCount !== (page.Contents?.length ?? 0)))
        )
          throw new Error("Incomplete storage capture.");
        for (const object of page.Contents ?? []) {
          if (!object.Key || !object.Key.startsWith(prefix))
            throw new Error("Invalid storage listing scope.");
          if (!count(object.Key, object.Size))
            return result("partial", "scan_limit");
        }
        cursor = page.IsTruncated ? page.NextContinuationToken : undefined;
        if (page.IsTruncated && (!cursor || cursors.has(cursor)))
          return result("partial", "scan_limit");
        if (cursor) cursors.add(cursor);
      } while (cursor);
    }
    for (const key of new Set(sourceKeys)) {
      if (prefixes.some((prefix) => key.startsWith(prefix))) continue;
      if (seen.size >= maxObjects) return result("partial", "scan_limit");
      signal.throwIfAborted();
      try {
        const object = await client.send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
          { abortSignal: signal },
        );
        if (!count(key, object.ContentLength))
          return result("partial", "scan_limit");
      } catch (error) {
        if (
          (error as { $metadata?: { httpStatusCode?: number } }).$metadata
            ?.httpStatusCode !== 404
        )
          throw error;
      }
    }
    return result("complete", null);
  } catch {
    return result("error", "storage_unavailable");
  }
}
