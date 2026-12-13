import type { RequestOptions } from "./types.js";
import type {
  CreateAudioTrackUpload,
  TrackUploadComplete,
  TrackUploadCreateOptions,
  TrackUploadSession,
  TrackUploadSignRequest,
  TrackUploadSignature,
} from "./track-uploads.js";
import type { TransferOptions } from "./track-file-upload.js";
import {
  content,
  field,
  decode,
  encode,
  xmlError,
} from "./track-upload-xml.js";
export type AudioTrackFileMetadata = Omit<
  CreateAudioTrackUpload,
  "sizeBytes" | "fingerprint"
>;
export interface AudioTrackFileUploadOptions extends TransferOptions {
  idempotencyKey: string;
}
export interface AudioTrackFileResumeOptions extends TransferOptions {
  filename: string;
}
interface Resources {
  createAudio(
    assetId: string,
    body: CreateAudioTrackUpload,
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
const MAX_BYTES = 5 * 1024 ** 3,
  HASH_BLOCK = 1024 ** 2,
  MAX_XML = 1024 ** 2;
function timeout(options: TransferOptions) {
  const ms = options.timeoutMs ?? 120000;
  if (!Number.isInteger(ms) || ms < 1 || ms > 2147483647)
    throw new TypeError("Invalid upload timeout.");
  return ms;
}
async function snapshot(source: Blob | Uint8Array, options: TransferOptions) {
  timeout(options);
  options.signal?.throwIfAborted();
  const size =
    source instanceof Uint8Array
      ? source.byteLength
      : source instanceof Blob
        ? source.size
        : 0;
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES)
    throw new TypeError("Audio files must contain 1 byte to 5 GiB.");
  // Copy mutable input before the first await; file-backed Blobs retain Node's modification checks.
  const blob =
    source instanceof Uint8Array ? new Blob([new Uint8Array(source)]) : source;
  const { createHash } = await import("node:crypto"),
    hash = createHash("sha256");
  for (let offset = 0; offset < size; offset += HASH_BLOCK) {
    options.signal?.throwIfAborted();
    hash.update(
      new Uint8Array(
        await blob
          .slice(offset, Math.min(size, offset + HASH_BLOCK))
          .arrayBuffer(),
      ),
    );
  }
  options.signal?.throwIfAborted();
  return { blob, fingerprint: hash.digest("hex") };
}
function verify(
  s: TrackUploadSession,
  filename: string,
  blob: Blob,
  fingerprint: string,
) {
  if (!s || s.trackType !== "audio")
    throw new Error("Session is not an audio upload.");
  if (
    !s.uploadId ||
    !s.assetId ||
    !s.trackId ||
    !s.key ||
    s.filename !== filename ||
    s.sizeBytes !== blob.size ||
    s.fingerprint !== fingerprint
  )
    throw new Error("Session does not match the original file.");
  if (!["creating", "uploading", "completed"].includes(s.status))
    throw new Error("Upload session is closed.");
  if (
    s.status !== "completed" &&
    (!Number.isFinite(Date.parse(s.expiresAt)) ||
      Date.parse(s.expiresAt) <= Date.now())
  )
    throw new Error("Upload session has expired.");
  if (
    !Number.isSafeInteger(s.partSize) ||
    s.partSize < 5 * 1024 ** 2 ||
    s.partSize > 64 * 1024 ** 2 ||
    Math.ceil(blob.size / s.partSize) > 1000
  )
    throw new Error("Unsupported audio upload part size.");
}
function etag(value: string) {
  if (!value || value.length > 1024 || /[\u0000-\u001f\u007f]/.test(value))
    throw xmlError();
  return value;
}
function listed(xml: string, s: TrackUploadSession) {
  const body = content(xml, "ListPartsResult");
  if (
    decode(field(body, "Key")) !== s.key ||
    decode(field(body, "UploadId")) !== s.s3UploadId ||
    field(body, "IsTruncated") !== "false"
  )
    throw xmlError();
  const parts = new Map<number, string>();
  let previous = 0;
  const matches = Array.from(body.matchAll(/<Part>([\s\S]*?)<\/Part>/g));
  if (
    /<(?:\w+:)?Part(?:\s|>)/.test(body.replace(/<Part>[\s\S]*?<\/Part>/g, ""))
  )
    throw xmlError();
  for (const match of matches) {
    const number = field(match[1], "PartNumber"),
      size = field(match[1], "Size"),
      n = Number(number);
    if (
      !/^[1-9]\d*$/.test(number) ||
      !Number.isSafeInteger(n) ||
      n <= previous ||
      n > Math.ceil(s.sizeBytes / s.partSize) ||
      !/^\d+$/.test(size) ||
      Number(size) !== Math.min(s.partSize, s.sizeBytes - (n - 1) * s.partSize)
    )
      throw xmlError();
    parts.set(n, etag(decode(field(match[1], "ETag"))));
    previous = n;
  }
  return parts;
}
/** Node22 server-side audio transfer. Authentication remains on the API transport. */
export function createAudioFileTransfers(
  resources: Resources,
  getFetch: () => typeof fetch,
) {
  async function transfer(
    session: TrackUploadSession,
    filename: string,
    blob: Blob,
    fingerprint: string,
    options: TransferOptions,
  ) {
    const timeoutMs = timeout(options),
      check = () => options.signal?.throwIfAborted();
    verify(session, filename, blob, fingerprint);
    check();
    await options.onSession?.({ ...session });
    check();
    const progress = async (n: number) => {
      check();
      await options.onProgress?.(n, blob.size);
      check();
    };
    const completeResult = (result: TrackUploadComplete) => {
      if (
        result.assetId !== session.assetId ||
        result.trackId !== session.trackId ||
        result.status !== "completed"
      )
        throw new Error("Completion identity changed.");
      return result;
    };
    const done = {
      assetId: session.assetId,
      trackId: session.trackId,
      status: "completed" as const,
    };
    if (session.status === "completed") {
      await progress(blob.size);
      return done;
    }
    await progress(0);
    try {
      const result = completeResult(
        await resources.complete(session.uploadId, options),
      );
      check();
      await progress(blob.size);
      return result;
    } catch (cause) {
      check();
      const error = cause as { status?: number; type?: string };
      if (error?.status !== 409 || error.type !== "UPLOAD_INCOMPLETE")
        throw cause;
    }
    const prepared = await resources.prepare(session.uploadId, options);
    check();
    verify(prepared, filename, blob, fingerprint);
    if (
      prepared.uploadId !== session.uploadId ||
      prepared.assetId !== session.assetId ||
      prepared.trackId !== session.trackId ||
      prepared.key !== session.key ||
      prepared.partSize !== session.partSize ||
      (session.s3UploadId && session.s3UploadId !== prepared.s3UploadId)
    )
      throw new Error("Prepared session identity changed.");
    session = prepared;
    if (session.status === "completed") {
      await progress(blob.size);
      return done;
    }
    if (!session.s3UploadId)
      throw new Error("Multipart session is unavailable.");
    const storage = options.fetch ?? getFetch();
    async function send(
      method: "GET" | "PUT" | "POST",
      body?: Blob | string,
      partNumber?: number,
    ) {
      check();
      const signature = await resources.sign(
        session.uploadId,
        {
          method,
          key: session.key,
          uploadId: session.s3UploadId!,
          ...(partNumber ? { partNumber } : {}),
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
        body,
        signal,
        redirect: "error",
        credentials: "omit",
      });
      check();
      if (
        !response.ok ||
        response.redirected ||
        response.type === "opaqueredirect" ||
        response.headers.has("location")
      ) {
        await response.body?.cancel();
        throw new Error(`S3 ${method} failed (${response.status}).`);
      }
      return { response, signal };
    }
    async function text({
      response,
      signal,
    }: {
      response: Response;
      signal: AbortSignal;
    }) {
      const reader = response.body?.getReader();
      if (!reader) throw xmlError();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          check();
          signal.throwIfAborted();
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > MAX_XML) throw xmlError();
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
    const parts = listed(await text(await send("GET")), session);
    check();
    let received = 0;
    for (const n of parts.keys())
      received += Math.min(
        session.partSize,
        blob.size - (n - 1) * session.partSize,
      );
    if (received) await progress(received);
    for (let n = 1; n <= Math.ceil(blob.size / session.partSize); n++)
      if (!parts.has(n)) {
        const body = blob.slice(
          (n - 1) * session.partSize,
          Math.min(blob.size, n * session.partSize),
        );
        const { response } = await send("PUT", body, n);
        const value = response.headers.get("etag");
        await response.body?.cancel();
        parts.set(n, etag(value ?? ""));
        received += body.size;
        await progress(received);
      }
    const xml =
      "<CompleteMultipartUpload>" +
      [...parts]
        .sort(([a], [b]) => a - b)
        .map(
          ([n, value]) =>
            `<Part><PartNumber>${n}</PartNumber><ETag>${encode(value)}</ETag></Part>`,
        )
        .join("") +
      "</CompleteMultipartUpload>";
    if (
      decode(
        field(
          content(
            await text(await send("POST", xml)),
            "CompleteMultipartUploadResult",
          ),
          "Key",
        ),
      ) !== session.key
    )
      throw xmlError();
    check();
    const result = await resources.complete(session.uploadId, options);
    check();
    return completeResult(result);
  }
  return {
    uploadAudio: async (
      assetId: string,
      source: Blob | Uint8Array,
      metadata: AudioTrackFileMetadata,
      options: AudioTrackFileUploadOptions,
    ): Promise<TrackUploadComplete> => {
      if (
        !options ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          options.idempotencyKey,
        )
      )
        throw new TypeError("An idempotency UUID is required.");
      const { blob, fingerprint } = await snapshot(source, options);
      const session = await resources.createAudio(
        assetId,
        { ...metadata, sizeBytes: blob.size, fingerprint },
        options,
      );
      if (session.assetId !== assetId)
        throw new Error("Session asset does not match.");
      return transfer(session, metadata.filename, blob, fingerprint, options);
    },
    resumeAudio: async (
      uploadId: string,
      source: Blob | Uint8Array,
      options: AudioTrackFileResumeOptions,
    ): Promise<TrackUploadComplete> => {
      if (!options?.filename)
        throw new TypeError("Original filename is required.");
      const { blob, fingerprint } = await snapshot(source, options),
        session = await resources.retrieve(uploadId, options);
      if (session.uploadId !== uploadId)
        throw new Error("Session identity does not match.");
      return transfer(session, options.filename, blob, fingerprint, options);
    },
  };
}
