export interface UploadOptions {
  chunkSize?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetch?: typeof fetch;
  onProgress?: (bytes: number, total: number) => void;
}
/** Capability upload: deliberately independent of the administrative API client. */
export async function uploadFile(
  url: string,
  source: Blob | Uint8Array,
  options: UploadOptions = {},
): Promise<void> {
  const target = new URL(url);
  if (
    !["http:", "https:"].includes(target.protocol) ||
    target.username ||
    target.password ||
    target.hash
  )
    throw new TypeError("Invalid upload URL.");
  const chunkSize = options.chunkSize ?? 8 * 1024 * 1024,
    timeoutMs = options.timeoutMs ?? 120000;
  if (
    !Number.isInteger(chunkSize) ||
    chunkSize < 262144 ||
    chunkSize > 64 * 1024 * 1024 ||
    chunkSize % 262144
  )
    throw new TypeError(
      "chunkSize must be a multiple of 256 KiB, at most 64 MiB.",
    );
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)
    throw new TypeError("Invalid upload timeout.");
  const total = source instanceof Uint8Array ? source.byteLength : source.size;
  if (!total || !Number.isSafeInteger(total))
    throw new TypeError("An upload must contain bytes.");
  const request = options.fetch ?? globalThis.fetch;
  const send = async (range: string, body?: Uint8Array) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    // HTTP 308 is this ingress protocol's resume response, not a navigation.
    const result = await request(target, {
      method: "PUT",
      redirect: "manual",
      signal: options.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout,
      headers: {
        "Content-Range": range,
        "Content-Type": "application/octet-stream",
        "X-Orilla-Upload-Protocol": "range-v1",
      },
      ...(body ? { body: body as BodyInit } : {}),
    });
    await result.body?.cancel();
    if (result.type === "opaqueredirect" || result.headers.has("location"))
      throw new Error("Upload redirects are not allowed.");
    return result;
  };
  const offset = (response: Response) => {
    const range = response.headers.get("range");
    if (!range) return 0;
    const match = /^bytes=0-(\d+)$/.exec(range);
    const next = match ? Number(match[1]) + 1 : NaN;
    if (!Number.isSafeInteger(next) || next < 0 || next > total)
      throw new Error("Invalid server upload offset.");
    return next;
  };
  const probe = await send(`bytes */${total}`);
  if (probe.status === 200) {
    options.onProgress?.(total, total);
    return;
  }
  if (probe.status !== 308 && probe.status !== 202)
    throw new Error(`Upload probe failed (${probe.status}).`);
  let received = offset(probe);
  options.onProgress?.(received, total);
  while (received < total) {
    options.signal?.throwIfAborted();
    const end = Math.min(total, received + chunkSize);
    const chunk =
      source instanceof Uint8Array
        ? source.subarray(received, end)
        : new Uint8Array(await source.slice(received, end).arrayBuffer());
    const result = await send(`bytes ${received}-${end - 1}/${total}`, chunk);
    if (result.status === 200) {
      if (end !== total)
        throw new Error("Server completed upload before all source bytes.");
      options.onProgress?.(total, total);
      return;
    }
    if (result.status !== 308 && result.status !== 202)
      throw new Error(`Upload chunk failed (${result.status}).`);
    const next = offset(result);
    if (next !== end)
      throw new Error("Server upload offset does not match accepted chunk.");
    received = next;
    options.onProgress?.(received, total);
  }
  const final = await send(`bytes */${total}`);
  if (final.status !== 200)
    throw new Error(`Upload finalization failed (${final.status}).`);
  options.onProgress?.(total, total);
}
