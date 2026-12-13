import { useState, type FormEvent } from "react";
import { Navigate } from "react-router";
import LegacyApp from "../library/Library";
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

export function LoginPage() {
  const { user, setUser, sessionError } = useSession();
  const [legacy, setLegacy] = useState(false);
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState<LoginChallenge | null>(null);
  async function login(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const s = await dashboardApi<LoginResult>(
        "/login",
        json("POST", { email, password }),
      );
      setPassword("");
      if ("mfa_required" in s) {
        setChallenge(s);
        return;
      }
      setCsrf(s.csrf);
      setUser(s.user);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (legacy)
    return (
      <>
        <LegacyApp />
        <button
          className="legacy-return text-button"
          onClick={() => setLegacy(false)}
        >
          Back to sign in
        </button>
      </>
    );
  if (user) return <Navigate to="/" replace />;
  return (
    <main className="connect-page">
      <div className="connect-brand">
        <Brand />
        <span className="local-label">Video platform</span>
      </div>
      <div className="connect-layout">
        <section className="connect-intro">
          <h1>
            All your video.
            <br />
            One workspace.
          </h1>
          <p>
            Organize your library, collaborate with your team, and connect your
            applications.
          </p>
          <div className="connect-features">
            <div>
              <NavigationIcon name="library" />
              <h2>From your file to every screen.</h2>
              <p>Resumable uploads, adaptive playback, and shareable links.</p>
            </div>
            <div>
              <NavigationIcon name="analytics" />
              <h2>Understand every playback.</h2>
              <p>
                Watch time, quality, and errors to help you understand your
                content.
              </p>
            </div>
            <div>
              <NavigationIcon name="tokens" />
              <h2>Connect your next idea.</h2>
              <p>An API and player to integrate video into your application.</p>
            </div>
          </div>
        </section>
        <section className="connect-form">
          {challenge ? (
            <MfaChallenge
              challenge={challenge}
              onCancel={() => {
                setChallenge(null);
                setError("");
              }}
              onSuccess={(session) => {
                setCsrf(session.csrf);
                setUser(session.user);
                setChallenge(null);
              }}
            />
          ) : (
            <>
              <h2>Sign in</h2>
              <p>Access your organizations and environments.</p>
              <form onSubmit={login} className="stack-form">
                <label>
                  Email address
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="username"
                    required
                  />
                </label>
                <label>
                  Password
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                    required
                  />
                </label>
                {(error || sessionError) && (
                  <p role="alert" className="error">
                    {error || sessionError}
                  </p>
                )}
                <button className="primary wide" disabled={busy}>
                  {busy ? "Signing in…" : "Sign in"}
                </button>
              </form>
              <a
                className="text-button legacy-option account-link"
                href="/forgot-password"
              >
                Forgot your password?
              </a>
              <button
                className="text-button legacy-option"
                onClick={() => setLegacy(true)}
              >
                Sign in with an API key
              </button>
            </>
          )}
        </section>
      </div>
      <footer className="connect-footer">
        Orilla Video · Your library and integrations
      </footer>
    </main>
  );
}
