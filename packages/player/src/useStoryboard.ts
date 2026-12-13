import { useEffect, useState } from "react";
import { fetchPreview } from "./image-client.js";

/** The API offers the same storyboard in JSON and WebVTT, with identical grants. */
export function useStoryboard(url: string | undefined, retry: number) {
  const [state, setState] = useState<{
    request?: string;
    src?: string;
    error?: string;
  }>({});
  useEffect(() => {
    if (!url) {
      setState({});
      return;
    }
    const abort = new AbortController();
    let objectUrl: string | undefined;
    setState({ request: url });
    void (async () => {
      const endpoint = new URL(url);
      endpoint.pathname = endpoint.pathname.replace(/\.json$/, ".vtt");
      const response = await fetchPreview(endpoint.href, abort.signal);
      const body = await response.blob();
      abort.signal.throwIfAborted();
      objectUrl = URL.createObjectURL(new Blob([body], { type: "text/vtt" }));
      setState({ request: url, src: objectUrl });
    })().catch(() => {
      if (!abort.signal.aborted)
        setState({
          request: url,
          error: "We could not load the thumbnails. Try again.",
        });
    });
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, retry]);
  return state.request === url ? state : {};
}
