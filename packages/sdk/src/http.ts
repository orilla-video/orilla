import type { RequestOptions } from "./types.js";

export class OrillaAPIError extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    public readonly messages: string[],
  ) {
    super(messages.join(" ") || `API request failed (${status}).`);
    this.name = "OrillaAPIError";
  }
}
export interface OrillaOptions {
  baseURL: string;
  tokenId: string;
  tokenSecret: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}
function validateBase(value: string): URL {
  const url = new URL(value);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new TypeError(
      "baseURL must be an HTTP(S) API URL without credentials, query or fragment.",
    );
  url.pathname = url.pathname.replace(/\/+$/, "") + "/";
  return url;
}
const checkedTimeout = (n: number) => {
  if (!Number.isFinite(n) || n <= 0 || n > 2147483647)
    throw new TypeError("Invalid request timeout.");
  return n;
};
export class APITransport {
  readonly baseURL: URL;
  readonly #auth: string;
  readonly fetch: typeof fetch;
  readonly #timeout: number;
  constructor(options: OrillaOptions) {
    this.baseURL = validateBase(options.baseURL);
    this.#timeout = checkedTimeout(options.timeoutMs ?? 30000);
    this.fetch = options.fetch ?? globalThis.fetch;
    if (
      !options.tokenId ||
      options.tokenId.includes(":") ||
      !options.tokenSecret
    )
      throw new TypeError("API token ID and secret are required.");
    this.#auth =
      "Basic " +
      btoa(
        Array.from(
          new TextEncoder().encode(`${options.tokenId}:${options.tokenSecret}`),
          (b) => String.fromCharCode(b),
        ).join(""),
      );
  }
  async request<T>(
    method: string,
    path: string,
    body: unknown,
    options: RequestOptions = {},
    query?: object,
    list = false,
    format: "json" | "csv" = "json",
  ): Promise<T> {
    const url = new URL(path, this.baseURL);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (Array.isArray(value))
        for (const item of value) url.searchParams.append(key, String(item));
      else if (value !== undefined)
        url.searchParams.set(
          key,
          String(value).replace(
            /^(\d)(?:\.(\d+))?e-(\d+)$/,
            (_, digit: string, fraction: string = "", exponent: string) =>
              "0." + "0".repeat(Number(exponent) - 1) + digit + fraction,
          ),
        );
    }
    const timeout = AbortSignal.timeout(
        checkedTimeout(options.timeoutMs ?? this.#timeout),
      ),
      signal = options.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout;
    const response = await this.fetch(url, {
      method,
      redirect: "error",
      signal,
      headers: {
        Authorization: this.#auth,
        ...(options.idempotencyKey === undefined
          ? {}
          : { "Idempotency-Key": options.idempotencyKey }),
        Accept: format === "csv" ? "text/csv" : "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 204) return undefined as T;
    if (response.ok && format === "csv") {
      if (
        !/^text\/csv(?:;|$)/i.test(response.headers.get("content-type") ?? "")
      )
        throw new Error("Invalid API CSV response.");
      return (await response.text()) as T;
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (!response.ok)
        throw new OrillaAPIError(response.status, "http_error", []);
      throw new Error("Invalid API JSON response.", { cause: error });
    }
    if (!response.ok) {
      const error = (
        payload as { error?: { type?: unknown; messages?: unknown } }
      )?.error;
      throw new OrillaAPIError(
        response.status,
        typeof error?.type === "string" ? error.type : "http_error",
        Array.isArray(error?.messages)
          ? error.messages.filter((m): m is string => typeof m === "string")
          : [],
      );
    }
    if (!payload || typeof payload !== "object" || !("data" in payload))
      throw new Error("Invalid API data envelope.");
    return (list ? payload : payload.data) as T;
  }
}
