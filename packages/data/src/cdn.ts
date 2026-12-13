export const MAX_CDN_TRACE_SELECTOR_LENGTH = 4096;
/** Provider labels only: never retain response headers, URLs or authorization. */
export function cdnName(value: unknown): string | null {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value))
    return null;
  const name = value.trim().replace(/ +/g, "_").toLowerCase();
  return /^[a-z0-9][a-z0-9_.-]{0,127}$/.test(name) ? name : null;
}
