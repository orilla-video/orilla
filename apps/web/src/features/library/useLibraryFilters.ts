import { useState } from "react";
import { useQueryParameters } from "../../shared/hooks/useQueryParameters";
const statuses = ["all", "ready", "processing", "uploading", "errored"];
export function useLibraryFilters(routed: boolean) {
  const [parameters, patch] = useQueryParameters();
  const [localQuery, setLocalQuery] = useState(""),
    [localFilter, setLocalFilter] = useState("all");
  const query = routed ? (parameters.get("q") ?? "") : localQuery;
  const selected = parameters.get("status") ?? "all";
  const filter = routed
    ? statuses.includes(selected)
      ? selected
      : "all"
    : localFilter;
  function setQuery(value: string) {
    if (routed) patch({ q: value || null }, { replace: true });
    else setLocalQuery(value);
  }
  function setFilter(value: string) {
    if (routed) patch({ status: value === "all" ? null : value });
    else setLocalFilter(value);
  }
  return { query, filter, setQuery, setFilter };
}
