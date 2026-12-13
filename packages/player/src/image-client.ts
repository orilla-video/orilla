import { useEffect, useState } from "react";
export class PreviewAccessError extends Error {}
async function pause(ms: number, signal: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    const done = () => {
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
export async function fetchPreview(
  url: string,
  signal: AbortSignal,
): Promise<Response> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      cache: "no-store",
      // Domain restrictions need the viewer origin; never send URL paths or tokens.
      referrerPolicy: "origin",
    });
    if (response.ok) return response;
    if (response.status === 401 || response.status === 403)
      throw new PreviewAccessError(
        "The preview link has expired. Renew playback.",
      );
    if (response.status !== 503 || !response.headers.has("Retry-After"))
      throw new Error("We could not prepare the image. Try again.");
    await response.body?.cancel();
    await pause(2000, signal);
  }
  throw new Error(
    "The image is still being prepared. Try again in a few seconds.",
  );
}
export function usePreviewImage(url: string | undefined, retry = 0) {
  const [state, setState] = useState<{
    request?: string;
    src?: string;
    loading: boolean;
    error: string;
  }>({ loading: false, error: "" });
  useEffect(() => {
    if (!url) {
      setState({ loading: false, error: "" });
      return;
    }
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setState({ request: url, loading: true, error: "" });
    void fetchPreview(url, controller.signal)
      .then((r) => r.blob())
      .then(async (blob) => {
        controller.signal.throwIfAborted();
        objectUrl = URL.createObjectURL(blob);
        const image = new Image();
        image.src = objectUrl;
        await image.decode();
        controller.signal.throwIfAborted();
        setState({ request: url, src: objectUrl, loading: false, error: "" });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setState({
            request: url,
            loading: false,
            error:
              error instanceof Error
                ? error.message
                : "We could not load the image. Try again.",
          });
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, retry]);
  return state.request === url
    ? state
    : { loading: Boolean(url), error: "", src: undefined };
}
export function playbackTime(value: number) {
  const seconds = Math.max(0, Math.floor(value || 0));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
