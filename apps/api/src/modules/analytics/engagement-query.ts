import { apiError } from "../../shared/auth.js";
import { dataQuery } from "./query-contract.js";

export function engagementQuery(
  url: string,
  tenant: string,
  kind: "heatmap" | "hotspots",
  now = Date.now(),
) {
  const params = new URL(url, "http://local").searchParams,
    allowed =
      kind === "heatmap"
        ? ["timeframe[]"]
        : ["timeframe[]", "limit", "order_direction"];
  for (const key of params.keys())
    if (
      !allowed.includes(key) ||
      (key !== "timeframe[]" && params.getAll(key).length !== 1)
    )
      throw apiError(
        400,
        "unsupported_option",
        "Unsupported engagement query option.",
      );
  const time = new URLSearchParams();
  for (const value of params.getAll("timeframe[]"))
    time.append("timeframe[]", value);
  if (!time.has("timeframe[]")) time.append("timeframe[]", "7:days");
  const query = dataQuery("/?" + time, tenant, [], "view_end", now);
  const direction = params.get("order_direction") ?? "desc";
  if (direction !== "asc" && direction !== "desc")
    throw apiError(400, "invalid_parameters", "Invalid engagement order.");
  const raw = params.get("limit");
  let limit: number | undefined;
  if (raw !== null) {
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 1000)
      throw apiError(
        400,
        "invalid_parameters",
        "Engagement limit must be between one and one thousand.",
      );
    limit = Number(raw);
  }
  return {
    timeframe: query.timeframe,
    where: query.where,
    values: query.values,
    direction: direction as "asc" | "desc",
    limit,
  };
}

/** Owned query escape for IDs that URL parsers treat as path navigation. */
export function engagementLookup(url: string, target: string, id: string) {
  const parsed = new URL(url, "http://local"),
    values = parsed.searchParams.getAll("orilla_video_id");
  if (!values.length) return { url, id };
  if (
    target !== "videos" ||
    id !== "_" ||
    values.length !== 1 ||
    (values[0] !== "." && values[0] !== "..")
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Invalid dot-segment video lookup.",
    );
  parsed.searchParams.delete("orilla_video_id");
  return { url: parsed.pathname + "?" + parsed.searchParams, id: values[0] };
}
