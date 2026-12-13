import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { config } from "../../core/infrastructure/config.js";
import { isPublicAddress } from "../../core/notifications/webhooks.js";

// Messages intentionally contain no source URL: query strings may contain credentials.
export class SourceError extends Error {
  constructor(
    readonly code: string,
    readonly permanent = true,
  ) {
    super(code);
  }
}
export function validateSourceUrl(address: string): URL {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new SourceError("INVALID_SOURCE_URL");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    (isIP(host) && !isPublicAddress(host))
  )
    throw new SourceError("SOURCE_ADDRESS_BLOCKED");
  return url;
}
export type DownloadOptions = {
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
  idleMs?: number;
  byteRange?: { offset: number; length: number };
  onResolvedUrl?: (url: string) => void;
};
type Address = { address: string; family: number };
type Dependencies = {
  resolve: (hostname: string) => Promise<Address[]>;
  open: (
    url: URL,
    options: RequestOptions,
    callback: (response: IncomingMessage) => void,
  ) => ReturnType<typeof httpRequest>;
};
const defaults: Dependencies = {
  resolve: (hostname) => lookup(hostname, { all: true }),
  open: (url, options, callback) =>
    (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      options,
      callback,
    ),
};
/** Dependency injection is for deterministic network tests; address checks always run. */
export function createSourceDownloader(dependencies: Dependencies = defaults) {
  return async function downloadSource(
    address: string,
    destination: string,
    options: DownloadOptions = {},
  ) {
    const controller = new AbortController();
    const abort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const timeout = setTimeout(
      () => controller.abort(new SourceError("SOURCE_TIMEOUT", false)),
      options.timeoutMs ?? 15 * 60_000,
    );
    const signal = controller.signal;
    const maxBytes = options.maxBytes ?? config.maxBytes;
    let response: IncomingMessage | undefined;
    try {
      const range = options.byteRange;
      if (
        range &&
        (!Number.isSafeInteger(range.offset) ||
          range.offset < 0 ||
          !Number.isSafeInteger(range.length) ||
          range.length < 1 ||
          !Number.isSafeInteger(range.offset + range.length))
      )
        throw new SourceError("SOURCE_RANGE_INVALID");
      let url = validateSourceUrl(address);
      for (let redirects = 0; ; redirects++) {
        signal.throwIfAborted();
        const host = url.hostname.replace(/^\[|\]$/g, "");
        // Bound DNS time too. The OS lookup may finish later but cannot start a request after abort.
        const addresses = await new Promise<Address[]>((resolve, reject) => {
          const cancel = () => reject(signal.reason);
          signal.addEventListener("abort", cancel, { once: true });
          dependencies
            .resolve(host)
            .then(resolve, reject)
            .finally(() => signal.removeEventListener("abort", cancel));
        });
        signal.throwIfAborted();
        if (
          !addresses.length ||
          addresses.some((a) => !isPublicAddress(a.address))
        )
          throw new SourceError("SOURCE_ADDRESS_BLOCKED");
        const target = addresses[0];
        response = await new Promise<IncomingMessage>((resolve, reject) => {
          const request = dependencies.open(
            url,
            {
              method: "GET",
              agent: false,
              signal,
              family: target.family,
              headers: {
                "User-Agent": "Orilla-Ingest/1.0",
                "Accept-Encoding": "identity",
                ...(range
                  ? {
                      Range: `bytes=${range.offset}-${range.offset + range.length - 1}`,
                    }
                  : {}),
              },
              lookup: ((
                _host: unknown,
                opts: { all?: boolean },
                callback: (...args: unknown[]) => void,
              ) =>
                opts.all
                  ? callback(null, [target])
                  : callback(null, target.address, target.family)) as never,
            },
            resolve,
          );
          request.setTimeout(options.idleMs ?? 30_000, () =>
            request.destroy(new SourceError("SOURCE_TIMEOUT", false)),
          );
          request.on("error", reject);
          request.end();
        });
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = response.headers.location;
          response.destroy();
          if (!location || redirects >= 5)
            throw new SourceError("SOURCE_REDIRECT_LIMIT");
          let next: URL;
          try {
            next = validateSourceUrl(new URL(location, url).href);
          } catch {
            throw new SourceError("SOURCE_ADDRESS_BLOCKED");
          }
          if (url.protocol === "https:" && next.protocol !== "https:")
            throw new SourceError("SOURCE_INSECURE_REDIRECT");
          url = next;
          continue;
        }
        if (range && status >= 400)
          throw new SourceError(
            "SOURCE_HTTP_ERROR",
            status < 500 && ![408, 429].includes(status),
          );
        if (range) {
          const content = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
            response.headers["content-range"] ?? "",
          );
          if (
            status !== 206 ||
            !content ||
            Number(content[1]) !== range.offset ||
            Number(content[2]) !== range.offset + range.length - 1 ||
            !Number.isSafeInteger(Number(content[3])) ||
            Number(content[3]) <= Number(content[2])
          )
            throw new SourceError("SOURCE_RANGE_INVALID");
        }
        if (status !== (range ? 206 : 200))
          throw new SourceError(
            "SOURCE_HTTP_ERROR",
            status < 500 && ![408, 429].includes(status),
          );
        if (
          response.headers["content-encoding"] &&
          response.headers["content-encoding"] !== "identity"
        )
          throw new SourceError("SOURCE_ENCODING_UNSUPPORTED");
        const declared = response.headers["content-length"];
        if (
          declared !== undefined &&
          (!/^\d+$/.test(declared) || Number(declared) > maxBytes)
        )
          throw new SourceError("SOURCE_TOO_LARGE");
        let size = 0;
        const limiter = new Transform({
          transform(chunk, _encoding, callback) {
            size += chunk.length;
            callback(
              size > maxBytes ? new SourceError("SOURCE_TOO_LARGE") : null,
              chunk,
            );
          },
        });
        options.onResolvedUrl?.(url.href);
        await pipeline(
          response,
          limiter,
          createWriteStream(destination, { flags: "wx", mode: 0o600 }),
          { signal },
        );
        if (size === 0) throw new SourceError("SOURCE_EMPTY");
        if (range && size !== range.length)
          throw new SourceError("SOURCE_RANGE_INVALID");
        return size;
      }
    } catch (error) {
      await rm(destination, { force: true });
      if (error instanceof SourceError) throw error;
      if (signal.aborted) throw signal.reason;
      throw new SourceError("SOURCE_DOWNLOAD_FAILED", false);
    } finally {
      response?.destroy();
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abort);
    }
  };
}
export const downloadSource = createSourceDownloader();
