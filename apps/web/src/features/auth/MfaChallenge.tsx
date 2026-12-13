import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  dashboardApi,
  json,
  type LoginChallenge,
  type LoginSuccess,
} from "../../shared/api/dashboard-client";
export function MfaChallenge({
  challenge,
  onSuccess,
  onCancel,
}: {
  challenge: LoginChallenge;
  onSuccess: (session: LoginSuccess) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [code, setCode] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [now, setNow] = useState(Date.now());
  const alive = useRef(true),
    controller = useRef(new AbortController());
  useEffect(() => {
    alive.current = true;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      alive.current = false;
      clearInterval(timer);
      controller.current.abort();
    };
  }, []);
  const expired = now >= new Date(challenge.expires_at).getTime();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || expired) return;
    setBusy(true);
    setError("");
    try {
      const session = await dashboardApi<LoginSuccess>("/login/mfa", {
        ...json("POST", { challenge: challenge.challenge, code }),
        signal: controller.current.signal,
      });
      if (!alive.current) return;
      setCode("");
      await onSuccess(session);
    } catch (cause) {
      if (alive.current) setError((cause as Error).message);
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  return (
    <>
      <h2>Verify your sign-in</h2>
      <p>
        Enter a 6-digit code from your app or one of your recovery codes. Each
        code can only be used once.
      </p>
      {expired && (
        <p role="alert" className="error">
          This request expired. Enter your password again to start a new one.
        </p>
      )}
      <form className="stack-form" onSubmit={submit}>
        <label>
          Authentication or recovery code
          <input
            autoFocus
            autoComplete="one-time-code"
            autoCapitalize="none"
            spellCheck={false}
            required
            maxLength={64}
            value={code}
            disabled={busy || expired}
            onChange={(e) => setCode(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <button className="primary wide" disabled={busy || expired}>
          {busy ? "Verifying…" : "Verify and sign in"}
        </button>
      </form>
      <button
        className="text-button account-link legacy-option"
        disabled={busy}
        onClick={() => {
          setCode("");
          onCancel();
        }}
      >
        Back to password
      </button>
    </>
  );
}
