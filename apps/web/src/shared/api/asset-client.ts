import { sessionHeaders } from "./dashboard-client";
export async function api<T>(
  apiKey: string,
  path: string,
  init: RequestInit = {},
  format: "json" | "csv" = "json",
): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
      ...(apiKey.startsWith("session:")
        ? sessionHeaders(apiKey.slice(8))
        : { Authorization: `Bearer ${apiKey}` }),
    },
  });
  if (response.ok && format === "csv") {
    if (!/^text\/csv(?:;|$)/i.test(response.headers.get("content-type") ?? ""))
      throw new Error("The response is not a valid CSV file.");
    return (await response.blob()) as T;
  }
  const body = await response.json().catch(() => null);
  if (response.status === 401 && apiKey.startsWith("session:"))
    window.dispatchEvent(new Event("orilla-session-expired"));
  if (!response.ok)
    throw Object.assign(
      new Error(
        body?.message ||
          body?.error?.message ||
          (response.status === 401
            ? "Invalid key. Check your workspace key."
            : `The request failed (${response.status}). Try again.`),
      ),
      { status: response.status, code: body?.code ?? body?.error?.type },
    );
  return body as T;
}
