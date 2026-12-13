export function bytes(value: number | string) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return "—";
  return n >= 1024 ** 3
    ? `${(n / 1024 ** 3).toFixed(2)} GiB`
    : `${(n / 1024 ** 2).toFixed(1)} MiB`;
}
export function duration(value: number | null) {
  if (value == null) return "—";
  const seconds = Math.floor(value);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
export function date(value: Date | string) {
  return new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(value));
}
export function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : "An error occurred. Try again.";
}
