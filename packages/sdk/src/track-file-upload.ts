import type { RequestOptions } from "./types.js";
import {
  content,
  field,
  decode,
  encode,
  xmlError,
} from "./track-upload-xml.js";
import type {
  CreateTextTrackUpload,
  TrackUploadComplete,
  TrackUploadCreateOptions,
  TrackUploadSession,
  TrackUploadSignRequest,
  TrackUploadSignature,
} from "./track-uploads.js";

type Metadata<T> = T extends unknown
  ? Omit<T, "sizeBytes" | "fingerprint">
  : never;
export type TextTrackFileMetadata = Metadata<CreateTextTrackUpload>;
export interface TransferOptions extends RequestOptions {
  /** Overrides the storage transport only. API requests retain the client transport. */
  fetch?: typeof fetch;
  onSession?: (session: TrackUploadSession) => void | Promise<void>;
  /** Bytes acknowledged by storage, not track processing progress. */
  onProgress?: (bytes: number, total: number) => void | Promise<void>;
}
export interface TextTrackFileUploadOptions extends TransferOptions {
  idempotencyKey: string;
}
export interface TextTrackFileResumeOptions extends TransferOptions {
  filename: string;
}
interface Resources {
  createText(
    assetId: string,
    body: CreateTextTrackUpload,
    options: TrackUploadCreateOptions,
  ): Promise<TrackUploadSession>;
  retrieve(
    uploadId: string,
    options?: RequestOptions,
  ): Promise<TrackUploadSession>;
  prepare(
    uploadId: string,
    options?: RequestOptions,
  ): Promise<TrackUploadSession>;
  sign(
    uploadId: string,
    body: TrackUploadSignRequest,
    options?: RequestOptions,
  ): Promise<TrackUploadSignature>;
  complete(
    uploadId: string,
    options?: RequestOptions,
  ): Promise<TrackUploadComplete>;
}
const MAX_BYTES = 5242880,
  MAX_XML = 65536;
function listedETag(xml: string, total: number, session: TrackUploadSession) {
  const body = content(xml, "ListPartsResult");
  if (
    decode(field(body, "Key")) !== session.key ||
    decode(field(body, "UploadId")) !== session.s3UploadId
  )
    throw xmlError();
  if (/<IsTruncated>/.test(body) && field(body, "IsTruncated") !== "false")
    throw xmlError();
  const parts = Array.from(body.matchAll(/<Part>([\s\S]*?)<\/Part>/g));
  if (
    parts.length > 1 ||
    /<(?:\w+:)?Part(?:\s|>)/.test(body.replace(/<Part>[\s\S]*?<\/Part>/g, ""))
  )
    throw xmlError();
  if (parts.length === 0) return undefined;
  const part = parts[0][1],
    number = field(part, "PartNumber"),
    size = field(part, "Size");
  if (number !== "1" || !/^\d+$/.test(size) || Number(size) !== total)
    throw xmlError();
  const etag = decode(field(part, "ETag"));
  if (!etag || etag.length > 1024 || /[\u0000-\u001f\u007f]/.test(etag))
    throw xmlError();
  return etag;
}
async function sourceBytes(source: Blob | Uint8Array, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const size =
    source instanceof Uint8Array
      ? source.byteLength
      : source instanceof Blob
        ? source.size
        : 0;
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES)
    throw new TypeError("Text files must contain 1 byte to 5 MiB.");
  const bytes =
    source instanceof Uint8Array
      ? new Uint8Array(source)
      : new Uint8Array(await source.arrayBuffer());
  const fingerprint = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (v) => v.toString(16).padStart(2, "0"),
  ).join("");
  signal?.throwIfAborted();
  return { bytes, fingerprint };
}
function verify(
  session: TrackUploadSession,
  filename: string,
  bytes: Uint8Array,
  fingerprint: string,
) {
  if (
    !session ||
    typeof session.uploadId !== "string" ||
    !session.uploadId ||
    !session.assetId ||
    !session.trackId ||
    !session.key ||
    session.filename !== filename ||
    session.sizeBytes !== bytes.length ||
    session.fingerprint !== fingerprint
  )
    throw new Error("Session does not match the original file.");
  if (!["creating", "uploading", "completed"].includes(session.status))
    throw new Error("Upload session is closed.");
  if (
    session.status !== "completed" &&
    (!Number.isFinite(Date.parse(session.expiresAt)) ||
      Date.parse(session.expiresAt) <= Date.now())
  )
    throw new Error("Upload session has expired.");
  if (
    !Number.isSafeInteger(session.partSize) ||
    session.partSize < bytes.length
  )
    throw new Error("Unsupported text upload part size.");
}
/** Server-side Basic client orchestration. Does not expose credentials in signed storage requests. */
export function createTextFileTransfers(
  resources: Resources,
  getFetch: () => typeof fetch,
) {
  async function transfer(
    session: TrackUploadSession,
    filename: string,
    bytes: Uint8Array,
    fingerprint: string,
    options: TransferOptions,
  ) {
    const timeoutMs = options.timeoutMs ?? 120000;
    if (
      !Number.isInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > 2147483647
    )
      throw new TypeError("Invalid upload timeout.");
    const check = () => options.signal?.throwIfAborted();
    verify(session, filename, bytes, fingerprint);
    check();
    await options.onSession?.({ ...session });
    check();
    const progress = async (n: number) => {
      check();
      await options.onProgress?.(n, bytes.length);
      check();
    };
    const done = {
      assetId: session.assetId,
      trackId: session.trackId,
      status: "completed" as const,
    };
    if (session.status === "completed") {
      await progress(bytes.length);
      return done;
    }
    await progress(0);
    try {
      const result = await resources.complete(session.uploadId, options);
      check();
      await progress(bytes.length);
      return result;
    } catch (cause) {
      check();
      const error = cause as { status?: number; type?: string };
      if (error?.status !== 409 || error.type !== "UPLOAD_INCOMPLETE")
        throw cause;
    }
    const prepared = await resources.prepare(session.uploadId, options);
    check();
    verify(prepared, filename, bytes, fingerprint);
    if (
      prepared.uploadId !== session.uploadId ||
      prepared.assetId !== session.assetId ||
      prepared.trackId !== session.trackId ||
      prepared.key !== session.key
    )
      throw new Error("Prepared session identity changed.");
    session = prepared;
    if (session.status === "completed") {
      await progress(bytes.length);
      return done;
    }
    if (!session.s3UploadId)
      throw new Error("Multipart session is unavailable.");
    const storage = options.fetch ?? getFetch();
    async function send(
      method: "GET" | "PUT" | "POST",
      body?: Uint8Array | string,
    ) {
      check();
      const signature = await resources.sign(
        session.uploadId,
        {
          method,
          key: session.key,
          uploadId: session.s3UploadId!,
          ...(method === "PUT" ? { partNumber: 1 } : {}),
        },
        options,
      );
      check();
      const url = new URL(signature.url),
        headers = new Headers(signature.headers);
      if (
        !["https:", "http:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.hash ||
        signature.key !== session.key ||
        ["authorization", "cookie", "proxy-authorization"].some((h) =>
          headers.has(h),
        )
      )
        throw new Error("Invalid storage capability.");
      if (method === "POST") headers.set("content-type", "application/xml");
      const signal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      const response = await storage(url, {
        method,
        headers,
        body: body as BodyInit | undefined,
        signal,
        redirect: "error",
        credentials: "omit",
      });
      check();
      if (
        !response.ok ||
        response.type === "opaqueredirect" ||
        response.redirected ||
        response.headers.has("location")
      ) {
        await response.body?.cancel();
        throw new Error(`S3 ${method} failed (${response.status}).`);
      }
      return { response, signal };
    }
    async function text(result: { response: Response; signal: AbortSignal }) {
      const reader = result.response.body?.getReader();
      if (!reader) throw xmlError();
      let length = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          check();
          result.signal.throwIfAborted();
          const part = await reader.read();
          if (part.done) break;
          length += part.value.length;
          if (length > MAX_XML) throw xmlError();
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel();
      }
      const buffer = new Uint8Array(length);
      let at = 0;
      for (const chunk of chunks) {
        buffer.set(chunk, at);
        at += chunk.length;
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    }
    let etag = listedETag(await text(await send("GET")), bytes.length, session);
    check();
    if (!etag) {
      const { response } = await send("PUT", bytes);
      etag = response.headers.get("etag") ?? undefined;
      await response.body?.cancel();
      if (!etag || etag.length > 1024 || /[\u0000-\u001f\u007f]/.test(etag))
        throw xmlError();
    }
    await progress(bytes.length);
    const result = await text(
      await send(
        "POST",
        `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${encode(etag)}</ETag></Part></CompleteMultipartUpload>`,
      ),
    );
    if (
      decode(field(content(result, "CompleteMultipartUploadResult"), "Key")) !==
      session.key
    )
      throw xmlError();
    check();
    const completed = await resources.complete(session.uploadId, options);
    check();
    return completed;
  }
  return {
    uploadText: async (
      assetId: string,
      source: Blob | Uint8Array,
      metadata: TextTrackFileMetadata,
      options: TextTrackFileUploadOptions,
    ): Promise<TrackUploadComplete> => {
      if (
        !options ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          options.idempotencyKey,
        )
      )
        throw new TypeError("An idempotency UUID is required.");
      const { bytes, fingerprint } = await sourceBytes(source, options.signal);
      const session = await resources.createText(
        assetId,
        { ...metadata, sizeBytes: bytes.length, fingerprint },
        options,
      );
      if (session.assetId !== assetId)
        throw new Error("Session asset does not match.");
      return transfer(session, metadata.filename, bytes, fingerprint, options);
    },
    resumeText: async (
      uploadId: string,
      source: Blob | Uint8Array,
      options: TextTrackFileResumeOptions,
    ): Promise<TrackUploadComplete> => {
      if (!options?.filename)
        throw new TypeError("Original filename is required.");
      const { bytes, fingerprint } = await sourceBytes(source, options.signal),
        session = await resources.retrieve(uploadId, options);
      if (session.uploadId !== uploadId)
        throw new Error("Session identity does not match.");
      return transfer(session, options.filename, bytes, fingerprint, options);
    },
  };
}
