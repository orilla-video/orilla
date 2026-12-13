/** Observe the existing API probe; never acquire database or S3 credentials. */
export function createApiReadinessMetrics(
  target: string,
  { timeoutMs = 3000 }: { timeoutMs?: number } = {},
): () => Promise<string> {
  let url: URL;
  try {
    url = new URL(target);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.href.includes("?") ||
      url.href.includes("#") ||
      url.pathname !== "/health/ready" ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 3000
    )
      throw Error();
  } catch {
    throw Error("Invalid API readiness observation configuration.");
  }
  let inflight: Promise<string> | undefined;
  const observe = async () => {
    const controller = new AbortController();
    // A transport may not settle a pending fetch or stream read on abort.
    // Use one deadline for the entire probe, including all response chunks.
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Readiness timeout")),
        timeoutMs,
      );
      timer.unref();
    });
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let response: Response | undefined;
    let ready = false;
    try {
      response = await Promise.race([
        deadline,
        fetch(url, {
          signal: controller.signal,
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          headers: { Accept: "application/json" },
        }),
      ]);
      if (
        response.status !== 200 ||
        response.headers
          .get("content-type")
          ?.split(";")[0]
          .trim()
          .toLowerCase() !== "application/json" ||
        !response.body
      )
        throw Error();
      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      while (true) {
        const chunk = await Promise.race([deadline, reader.read()]);
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 1024) throw Error();
        chunks.push(chunk.value);
      }
      const body: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      );
      ready =
        typeof body === "object" &&
        body !== null &&
        "status" in body &&
        body.status === "ok";
    } catch {
      // An attempted but failed observation is unavailable, without error details.
    } finally {
      clearTimeout(timer);
      controller.abort();
      if (reader) void reader.cancel().catch(() => {});
      else if (response?.body) void response.body.cancel().catch(() => {});
    }
    return (
      "# HELP orilla_api_readiness_success Whether the configured API readiness endpoint reports ready.\n" +
      "# TYPE orilla_api_readiness_success gauge\n" +
      `orilla_api_readiness_success ${Number(ready)}\n` +
      "# HELP orilla_api_readiness_observed_timestamp_seconds Completion time of the API readiness observation in Unix seconds.\n" +
      "# TYPE orilla_api_readiness_observed_timestamp_seconds gauge\n" +
      `orilla_api_readiness_observed_timestamp_seconds ${Date.now() / 1000}\n`
    );
  };
  return () => {
    inflight ??= observe().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };
}
