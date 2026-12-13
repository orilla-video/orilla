import { useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/asset-client";
import type { DataViewDetail } from "../../../../../packages/sdk/src/data";

export function usePlaybackDetail(apiKey: string) {
  const [selected, setSelected] = useState<string | null>(null),
    [detail, setDetail] = useState<DataViewDetail | null>(null),
    [detailError, setDetailError] = useState(""),
    [detailAttempt, setDetailAttempt] = useState(0),
    [shownEvents, setShownEvents] = useState(100);
  const detailFocus = useRef<HTMLElement | null>(null),
    detailHeading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (selected && detailHeading.current) {
      detailHeading.current.focus();
      detailHeading.current.scrollIntoView({ block: "nearest" });
    }
  }, [selected]);
  useEffect(() => {
    setDetail(null);
    setDetailError("");
    setShownEvents(100);
    if (!selected) return;
    const controller = new AbortController();
    api<{ data: DataViewDetail }>(
      apiKey,
      "/v1/data/video-views/" + encodeURIComponent(selected),
      { signal: controller.signal },
    )
      .then((result) => {
        if (!controller.signal.aborted) setDetail(result.data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setDetailError(e.message);
      });
    return () => controller.abort();
  }, [apiKey, selected, detailAttempt]);
  function closeDetail() {
    setSelected(null);
    if (detailFocus.current?.isConnected) detailFocus.current.focus();
  }

  return {
    selected,
    setSelected,
    detailFocus,
    detailHeading,
    detail,
    detailError,
    shownEvents,
    closeDetail,
    retry: () => setDetailAttempt((n) => n + 1),
    showMore: () => setShownEvents((n) => n + 100),
    inspect: (id: string, trigger: HTMLElement) => {
      detailFocus.current = trigger;
      setSelected(id);
    },
  };
}
