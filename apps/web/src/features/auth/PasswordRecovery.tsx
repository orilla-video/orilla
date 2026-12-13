import { useEffect, useRef, useState, type FormEvent } from "react";
import { Brand } from "../library/Library";
import { dashboardApi, json, setCsrf } from "../../shared/api/dashboard-client";

// Capture once outside React initialization, so replaying a render cannot discard the link.
// Fragments never enter HTTP requests. Remove it before the recovery form is rendered.
let initialToken =
  location.pathname === "/reset-password" ? location.hash.slice(1) : "";
if (location.pathname === "/reset-password")
  history.replaceState(null, "", location.pathname);

export function PasswordRecovery() {
  const reset = location.pathname === "/reset-password";
  const [token, setToken] = useState(initialToken),
    [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [sent, setSent] = useState(false),
    [complete, setComplete] = useState(false);
  const [available, setAvailable] = useState<boolean | null>(null),
    [checking, setChecking] = useState(false),
    [availabilityError, setAvailabilityError] = useState("");
  const alive = useRef(true),
    controller = useRef(new AbortController()),
    availabilityVersion = useRef(0);
  const validToken =
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.[A-Za-z0-9_-]{43}$/i.test(
      token,
    );
  async function checkAvailability() {
    const version = ++availabilityVersion.current;
    setChecking(true);
    setAvailabilityError("");
    try {
      const result = await dashboardApi<{ available: boolean }>(
        "/password-recovery",
        { signal: controller.current.signal },
      );
      if (alive.current && version === availabilityVersion.current) {
        setAvailable(result.available);
        if (!result.available)
          setAvailabilityError(
            "Email recovery is unavailable. Contact your administrator.",
          );
      }
    } catch (cause) {
      if (alive.current && version === availabilityVersion.current) {
        setAvailable(false);
        setAvailabilityError((cause as Error).message);
      }
    } finally {
      if (alive.current && version === availabilityVersion.current)
        setChecking(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    if (!reset) void checkAvailability();
    return () => {
      alive.current = false;
      controller.current.abort();
    };
  }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || (!reset && !available)) return;
    setError("");
    if (reset && password !== confirmation) {
      setError("The passwords do not match. Check the confirmation.");
      return;
    }
    setBusy(true);
    try {
      await dashboardApi(
        reset ? "/password-recovery/reset" : "/password-recovery",
        {
          ...json("POST", reset ? { token, newPassword: password } : { email }),
          signal: controller.current.signal,
        },
      );
      if (!alive.current) return;
      if (reset) {
        setComplete(true);
        setToken("");
        initialToken = "";
        setPassword("");
        setConfirmation("");
        setCsrf("");
      } else setSent(true);
    } catch (cause) {
      if (alive.current)
        setError(
          (cause as Error).message +
            (reset
              ? " If you already chose this password, try signing in with it."
              : ""),
        );
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  return (
    <main className="connect-page">
      <div className="connect-brand">
        <Brand />
        <span className="local-label">Video platform</span>
      </div>
      <div className="connect-layout">
        <section className="connect-intro">
          <div className="intro-rule" />
          <h1>
            All your video.
            <br />
            One workspace.
          </h1>
          <p>
            Organize your library, collaborate with your team, and connect your
            applications.
          </p>
        </section>
        <section className="connect-form" aria-labelledby="recovery-title">
          <h2 id="recovery-title">
            {reset ? "Choose a new password" : "Recover your account"}
          </h2>
          <p>
            {reset
              ? "Use at least 12 characters. Saving will end your previous sessions."
              : "We will send you a password reset link if an account exists with that email."}
          </p>
          {checking && <p role="status">Checking availability…</p>}
          {availabilityError && (
            <>
              <p role="alert" className="error">
                {availabilityError}
              </p>
              <button
                className="text-button legacy-option"
                disabled={checking}
                onClick={() => void checkAvailability()}
              >
                Check availability
              </button>
            </>
          )}
          {complete ? (
            <p role="status">
              Password updated. Sign in with your new password.
            </p>
          ) : reset && !validToken ? (
            <p role="alert" className="error">
              A valid link is missing. Open your recovery email or request a new
              link.
            </p>
          ) : (
            <form
              className="stack-form"
              onSubmit={submit}
              aria-label={reset ? "Reset password" : "Request recovery"}
            >
              {reset ? (
                <>
                  <label>
                    New password
                    <input
                      autoFocus
                      type="password"
                      autoComplete="new-password"
                      minLength={12}
                      maxLength={256}
                      required
                      value={password}
                      disabled={busy}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </label>
                  <label>
                    Confirm password
                    <input
                      type="password"
                      autoComplete="new-password"
                      minLength={12}
                      maxLength={256}
                      required
                      value={confirmation}
                      disabled={busy}
                      onChange={(e) => setConfirmation(e.target.value)}
                    />
                  </label>
                </>
              ) : (
                <label>
                  Email address
                  <input
                    autoFocus
                    type="email"
                    autoComplete="email"
                    required
                    maxLength={254}
                    value={email}
                    disabled={busy}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setSent(false);
                    }}
                  />
                </label>
              )}
              {error && (
                <p role="alert" className="error">
                  {error}
                </p>
              )}
              {sent && (
                <p role="status">
                  If an account exists with that email, you will receive a link
                  that expires in 30 minutes. Check your spam folder, too.
                </p>
              )}
              <button
                className="primary wide"
                disabled={busy || (!reset && (checking || available !== true))}
              >
                {busy
                  ? reset
                    ? "Saving…"
                    : "Sending…"
                  : reset
                    ? "Save password"
                    : sent
                      ? "Send another link"
                      : "Send link"}
              </button>
            </form>
          )}
          <nav
            className="stack-form recovery-links"
            aria-label="Account access"
          >
            {reset && !complete && (
              <a className="text-button account-link" href="/forgot-password">
                Request another link
              </a>
            )}
            <a className="text-button account-link" href="/">
              Back to sign in
            </a>
          </nav>
        </section>
      </div>
      <footer className="connect-footer">
        Orilla Video · Your library and integrations
      </footer>
    </main>
  );
}
