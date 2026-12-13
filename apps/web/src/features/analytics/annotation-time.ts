/** Local calendar fields, avoiding offset arithmetic across historical/DST changes. */
export function annotationLocalInput(ms: number): string {
  const date = new Date(ms),
    pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}
export function annotationLocalSeconds(
  input: string,
  originalDate?: string,
): number {
  const match = input.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/,
  );
  if (!match) throw new Error("Check the date and time.");
  const canonical =
    match[1] + ":" + (match[2] ?? "00") + "." + (match[3] ?? "").padEnd(3, "0");
  // A note-only edit must not choose the other offset of an ambiguous DST hour.
  if (
    originalDate &&
    canonical === annotationLocalInput(Date.parse(originalDate))
  )
    return Date.parse(originalDate) / 1000;
  const ms = new Date(input).getTime();
  if (!Number.isFinite(ms) || annotationLocalInput(ms) !== canonical)
    throw new Error(
      "This date and time do not exist in your time zone. Choose another time.",
    );
  return ms / 1000;
}
