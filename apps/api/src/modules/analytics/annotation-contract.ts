import { apiError } from "../../shared/auth.js";

export type AnnotationInput = {
  dateMs: number;
  note: string;
  subPropertyId: string | null | undefined;
  expectedVersion?: number;
  requestId?: string;
};
const invalid = (message: string) =>
  apiError(400, "invalid_parameters", message);
export function annotationVersion(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 2147483646
  )
    throw invalid("Provide the current annotation version.");
  return value;
}
function unixMilliseconds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw invalid("Provide a finite Unix timestamp in seconds.");
  const date = new Date(value * 1000).getTime();
  // The public date-time schema uses four-digit RFC3339 years; also avoid
  // PostgreSQL's smaller BC range accepting a JS Date then failing in SQL.
  if (
    !Number.isFinite(date) ||
    date < -62135596800000 ||
    date > 253402300799999
  )
    throw invalid("Timestamp exceeds the supported date-time range.");
  return date;
}
export function annotationInput(
  input: unknown,
  mode: "create" | "update",
): AnnotationInput {
  const allowed = [
    "note",
    "date",
    "sub_property_id",
    ...(mode === "create" ? ["request_id"] : ["version"]),
  ];
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !allowed.includes(key))
  )
    throw invalid("Invalid annotation fields.");
  const body = input as Record<string, unknown>;
  if (
    typeof body.note !== "string" ||
    !body.note.trim() ||
    body.note.length > 4000 ||
    body.note.includes("\0")
  )
    throw invalid("Provide a nonempty note of up to 4000 characters.");
  if (
    "sub_property_id" in body &&
    (typeof body.sub_property_id !== "string" ||
      body.sub_property_id.length > 255 ||
      /[\u0000-\u001f\u007f]/.test(body.sub_property_id))
  )
    throw invalid("Provide a sub-property label of up to 255 characters.");
  if (
    "request_id" in body &&
    (typeof body.request_id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        body.request_id,
      ))
  )
    throw invalid("Provide a UUID creation request ID.");
  return {
    dateMs: unixMilliseconds(body.date),
    note: body.note,
    subPropertyId:
      body.sub_property_id === undefined
        ? undefined
        : body.sub_property_id === ""
          ? null
          : (body.sub_property_id as string),
    ...("version" in body
      ? { expectedVersion: annotationVersion(body.version) }
      : {}),
    ...("request_id" in body ? { requestId: body.request_id as string } : {}),
  };
}
export function annotationWindow(now: number): { start: number; end: number } {
  const date = new Date(now);
  const first = new Date(now);
  first.setUTCDate(1);
  first.setUTCMonth(first.getUTCMonth() - 13);
  const last = new Date(first);
  last.setUTCMonth(last.getUTCMonth() + 1);
  last.setUTCDate(0);
  first.setUTCDate(Math.min(date.getUTCDate(), last.getUTCDate()));
  return { start: first.getTime(), end: now + 14 * 86400000 };
}
export function assertAnnotationDate(
  dateMs: number,
  now: number,
  existingDateMs?: number,
): void {
  if (existingDateMs !== undefined && dateMs === existingDateMs) return;
  const window = annotationWindow(now);
  if (dateMs < window.start || dateMs > window.end)
    throw invalid(
      "Annotation dates must be within thirteen calendar months past and fourteen days future.",
    );
}
export function annotationQuery(url: string, now: number) {
  const query = new URL(url, "http://local").searchParams;
  for (const key of query.keys())
    if (
      !["page", "limit", "order_direction", "timeframe[]"].includes(key) ||
      (key !== "timeframe[]" && query.getAll(key).length !== 1)
    )
      throw invalid("Unsupported annotation query option.");
  const integer = (key: string, fallback: number, max: number) => {
    const value = query.get(key);
    if (value === null) return fallback;
    if (!/^[1-9]\d*$/.test(value) || Number(value) > max)
      throw invalid("Invalid annotation pagination.");
    return Number(value);
  };
  const page = integer("page", 1, 1000000),
    limit = integer("limit", 25, 100);
  const direction = query.get("order_direction") ?? "desc";
  if (direction !== "asc" && direction !== "desc")
    throw invalid("Invalid annotation order.");
  const timeframe = query.getAll("timeframe[]");
  let range: { start: number; end: number } | null = null;
  if (timeframe.length === 1) {
    const duration = timeframe[0].match(/^([1-9]\d*):(hours|days)$/);
    if (!duration)
      throw invalid(
        "Provide an annotation timeframe duration or two timestamps.",
      );
    const ms =
      Number(duration[1]) * (duration[2] === "hours" ? 3600000 : 86400000);
    if (ms > 400 * 86400000)
      throw invalid("Duration exceeds four hundred days.");
    range = { start: now - ms, end: now };
  } else if (timeframe.length === 2) {
    if (timeframe.some((value) => !value.trim()))
      throw invalid("Invalid annotation timestamps.");
    range = {
      start: unixMilliseconds(Number(timeframe[0])),
      end: unixMilliseconds(Number(timeframe[1])),
    };
    if (range.start >= range.end)
      throw invalid("Annotation timeframe must increase.");
  } else if (timeframe.length)
    throw invalid(
      "Provide an annotation timeframe duration or two timestamps.",
    );
  return {
    page,
    limit,
    offset: (page - 1) * limit,
    direction: direction === "asc" ? ("ASC" as const) : ("DESC" as const),
    range,
  };
}
