import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { createWriteStream, createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { config } from "./config.js";
import {
  beginAssetFileWrite,
  finishAssetFileWrite,
  beginAssetPrefixCleanup,
  finishAssetPrefixCleanup,
} from "./storage-write-intents.js";
const storageOptions = {
  region: "us-east-1",
  endpoint: config.s3Endpoint,
  forcePathStyle: true,
  credentials: {
    accessKeyId: config.s3AccessKey,
    secretAccessKey: config.s3SecretKey,
  },
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
} satisfies S3ClientConfig;
export const s3 = new S3Client(storageOptions);
// Reconciliation retries on its next pass. SDK retry sleeps can outlive aborts.
export const s3Observation = new S3Client({
  ...storageOptions,
  maxAttempts: 1,
});
// Cleanup has durable retries; do not spend its deadline in SDK retry sleeps.
export const s3Cleanup = new S3Client({ ...storageOptions, maxAttempts: 1 });
// Browser URLs are signed for their reachable origin; storage IO stays internal.
export const s3Public =
  config.s3PublicEndpoint === config.s3Endpoint
    ? s3
    : new S3Client({
        region: "us-east-1",
        endpoint: config.s3PublicEndpoint,
        forcePathStyle: true,
        credentials: {
          accessKeyId: config.s3AccessKey,
          secretAccessKey: config.s3SecretKey,
        },
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      });
export async function downloadObject(
  key: string,
  path: string,
  signal?: AbortSignal,
) {
  const response = await s3.send(
    new GetObjectCommand({ Bucket: config.bucket, Key: key }),
    { abortSignal: signal },
  );
  if (!response.Body) throw new Error("Source missing");
  await pipeline(
    response.Body as NodeJS.ReadableStream,
    createWriteStream(path),
    { signal },
  );
}
export async function uploadFile(
  key: string,
  path: string,
  signal?: AbortSignal,
) {
  const size = (await stat(path)).size;
  const mime = key.endsWith(".png")
    ? "image/png"
    : key.endsWith(".webp")
      ? "image/webp"
      : key.endsWith(".gif")
        ? "image/gif"
        : key.endsWith(".vtt")
          ? "text/vtt; charset=utf-8"
          : key.endsWith(".m3u8")
            ? "application/vnd.apple.mpegurl"
            : key.endsWith(".jpg")
              ? "image/jpeg"
              : key.endsWith(".m4a")
                ? "audio/mp4"
                : "video/mp4";
  const intent = await beginAssetFileWrite(key, size, signal);
  let body: ReturnType<typeof createReadStream> | undefined;
  let attempted = false;
  try {
    signal?.throwIfAborted();
    body = createReadStream(path);
    attempted = true;
    const response = await s3.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: body,
        ContentLength: size,
        ContentType: mime,
      }),
      { abortSignal: signal },
    );
    // A successful retry does not prove an earlier request cannot finish late.
    // Consumers that retire cleanup intent need an unambiguous write result.
    const confirmed =
      response.$metadata?.attempts === 1 &&
      response.$metadata.httpStatusCode !== undefined &&
      response.$metadata.httpStatusCode >= 200 &&
      response.$metadata.httpStatusCode < 300;
    if (confirmed) await finishAssetFileWrite(intent);
    return confirmed;
  } catch (error) {
    // A cancelled/no-request exit has no remote writer to keep uncertain.
    // Once send is invoked, only an unambiguous receipt can establish that.
    if (!attempted) await finishAssetFileWrite(intent);
    throw error;
  } finally {
    body?.destroy();
  }
}
export async function deletePrefix(prefix: string, signal?: AbortSignal) {
  if (typeof prefix !== "string" || !prefix.length)
    throw Error("Invalid cleanup prefix");
  const deadline = AbortSignal.timeout(10000);
  const cleanupSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
  const accounting = await beginAssetPrefixCleanup(prefix, cleanupSignal);
  let requests = 0;
  const options = () => {
    cleanupSignal.throwIfAborted();
    if (++requests > 100)
      throw Error("Prefix cleanup request budget exhausted");
    return { abortSignal: cleanupSignal };
  };
  // Fetch the first page repeatedly: deleting while using continuation offsets can skip objects.
  for (;;) {
    const list = await s3Cleanup.send(
      new ListObjectsV2Command({
        Bucket: config.bucket,
        Prefix: prefix,
        MaxKeys: 1000,
      }),
      options(),
    );
    cleanupSignal.throwIfAborted();
    const contents = list.Contents ?? [];
    if (
      contents.some(
        (item) => typeof item.Key !== "string" || !item.Key.startsWith(prefix),
      )
    )
      throw Error("Invalid prefix cleanup scope");
    if (
      contents.length > 1000 ||
      list.CommonPrefixes?.length ||
      (list.KeyCount !== undefined && list.KeyCount !== contents.length)
    )
      throw Error("Incomplete prefix cleanup observation");
    if (!contents.length) {
      if (list.IsTruncated !== false)
        throw Error("Incomplete prefix cleanup observation");
      await finishAssetPrefixCleanup(accounting, cleanupSignal);
      return;
    }
    const result = await s3Cleanup.send(
      new DeleteObjectsCommand({
        Bucket: config.bucket,
        Delete: { Objects: contents.map((x) => ({ Key: x.Key! })) },
      }),
      options(),
    );
    cleanupSignal.throwIfAborted();
    if (result.Errors?.length) throw new Error("Object cleanup failed");
  }
}
