import { useEffect, useState, type FormEvent } from "react";
import { Brand, NavigationIcon } from "../../app/WorkspaceShell";
import {
  dashboardApi,
  json,
  setCsrf,
  type LoginResult,
  type LoginChallenge,
} from "../../shared/api/dashboard-client";
import { MfaChallenge } from "./MfaChallenge";
import { useSession } from "../../app/SessionProvider";

export function InvitationPage() {
  const { user, restore } = useSession();
  const token = location.hash.slice(1);
  const [invite, setInvite] = useState<{
      email: string;
      role: string;
      organization: string;
      existing_user: boolean;
    } | null>(null),
    [error, setError] = useState(""),
    [name, setName] = useState(""),
    [password, setPassword] = useState(""),
    [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState<LoginChallenge | null>(null);
  async function acceptAuthorized() {
    const result = await dashboardApi<{ csrf: string }>(
      "/invitations/accept",
      json("POST", {
        token,
        ...(!invite?.existing_user ? { name, password } : {}),
      }),
    );
    setCsrf(result.csrf);
    await restore();
    location.assign("/");
  }
  useEffect(() => {
    dashboardApi<typeof invite>("/invitations/inspect", json("POST", { token }))
      .then(setInvite)
      .catch((e) => setError(e.message));
  }, [token]);
  async function accept(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (invite?.existing_user && !user) {
        const session = await dashboardApi<LoginResult>(
          "/login",
          json("POST", { email: invite.email, password }),
        );
        setPassword("");
        if ("mfa_required" in session) {
          setChallenge(session);
          return;
        }
        setCsrf(session.csrf);
      }
      await acceptAuthorized();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="invite-page">
      <Brand />
      <section className="connect-form">
        {challenge ? (
          <MfaChallenge
            challenge={challenge}
            onCancel={() => {
              setChallenge(null);
              setError("");
            }}
            onSuccess={async (session) => {
              setCsrf(session.csrf);
              await acceptAuthorized();
            }}
          />
        ) : (
          <>
            <h1>Join the team</h1>
            {invite && (
              <>
                <p>
                  {invite.organization} invites you using the email{" "}
                  {invite.email}.
                </p>
                <form className="stack-form" onSubmit={accept}>
                  {!invite.existing_user && (
                    <label>
                      Your name
                      <input
                        required
                        maxLength={120}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        autoComplete="name"
                      />
                    </label>
                  )}
                  {(!invite.existing_user || !user) && (
                    <label>
                      {invite.existing_user
                        ? "Your password"
                        : "Create a password"}
                      <input
                        type="password"
                        required
                        minLength={invite.existing_user ? 1 : 12}
                        maxLength={256}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete={
                          invite.existing_user
                            ? "current-password"
                            : "new-password"
                        }
                      />
                    </label>
                  )}
                  {!invite.existing_user && (
                    <p className="field-help">Use at least 12 characters.</p>
                  )}
                  <button className="primary" disabled={busy}>
                    {busy ? "Accepting…" : "Accept invitation"}
                  </button>
                </form>
              </>
            )}
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <a className="text-button" href="/">
              Go to home
            </a>
          </>
        )}
      </section>
    </main>
  );
}
