import { useEffect, useRef, useState } from "react";
import type { Asset } from "../../../../../packages/contracts/library";
import { api } from "../../shared/api/asset-client";
import { usePreviewImage } from "../../shared/api/image-client";
import type { Playback } from "./VideoPlayer";
import { Icon } from "./Icon";

export function AssetThumbnail({
  asset,
  apiKey,
}: {
  asset: Asset;
  apiKey: string;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [url, setUrl] = useState<string>();
  const preview = usePreviewImage(url);
  useEffect(() => {
    if (
      !root.current ||
      asset.status !== "ready" ||
      asset.media_type === "audio"
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "120px" },
    );
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [asset.status, asset.media_type]);
  useEffect(() => {
    if (!visible || asset.status !== "ready" || asset.media_type === "audio")
      return;
    const abort = new AbortController();
    setUrl(undefined);
    api<Playback>(apiKey, `/v1/assets/${asset.id}/playback`, {
      method: "POST",
      signal: abort.signal,
    })
      .then((descriptor) => {
        if (!abort.signal.aborted)
          setUrl(descriptor.posterUrl ?? descriptor.fallbackPosterUrl);
      })
      .catch(() => {
        /* A missing preview never prevents access to the asset. */
      });
    return () => abort.abort();
  }, [visible, apiKey, asset.id, asset.status, asset.thumbnail_time]);
  return (
    <span
      ref={root}
      className={`asset-preview ${preview.src ? "has-image" : ""}`}
      aria-hidden="true"
    >
      {preview.src ? (
        <img src={preview.src} alt="" />
      ) : (
        <Icon name={asset.status === "ready" ? "play" : "video"} size={22} />
      )}
    </span>
  );
}
