let csrf = "";
export function setCsrf(value: string) {
  csrf = value;
}
export function sessionHeaders(environmentId?: string): Record<string, string> {
  return {
    "X-CSRF-Token": csrf,
    ...(environmentId ? { "X-Environment-ID": environmentId } : {}),
  };
}
export async function dashboardApi<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch("/dashboard" + path, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...sessionHeaders(),
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const body = await response.json().catch(() => null);
  if (
    response.status === 401 &&
    ![
      "/login",
      "/login/mfa",
      "/password",
      "/session",
      "/invitations/accept",
    ].includes(path)
  )
    window.dispatchEvent(new Event("orilla-session-expired"));
  if (!response.ok)
    throw new Error(
      body?.message ??
        body?.error?.messages?.[0] ??
        `Could not complete the request (${response.status}).`,
    );
  return body as T;
}
export const json = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
export type User = { id: string; name: string; email: string };
export type Environment = { id: string; name: string };
export type Organization = {
  id: string;
  name: string;
  role: "admin" | "member" | "viewer";
  environments: Environment[];
};

export type LoginSuccess = { user: User; csrf: string };
export type LoginChallenge = {
  mfa_required: true;
  challenge: string;
  expires_at: string;
};
export type LoginResult = LoginSuccess | LoginChallenge;
