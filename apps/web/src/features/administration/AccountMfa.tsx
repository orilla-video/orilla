import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  dashboardApi,
  json,
  setCsrf,
  type LoginSuccess,
} from "../../shared/api/dashboard-client";
type Status = {
  enabled: boolean;
  available: boolean;
  recovery_codes_remaining: number;
};
type Enrollment = {
  id: string;
  secret: string;
  uri: string;
  qr_data_url: string;
  expires_at: string;
};
type Mode = "enroll" | "rotate" | "disable" | null;
export function AccountMfa({ userId }: { userId: string }) {
  const [status, setStatus] = useState<Status | null>(null),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [mode, setMode] = useState<Mode>(null),
    [password, setPassword] = useState(""),
    [proof, setProof] = useState(""),
    [enrollment, setEnrollment] = useState<Enrollment | null>(null),
    [codes, setCodes] = useState<string[]>([]),
    [saved, setSaved] = useState(false);
  const alive = useRef(true),
    operation = useRef(0),
    loadVersion = useRef(0),
    controller = useRef(new AbortController());
  async function load() {
    const version = ++loadVersion.current;
    setLoading(true);
    setError("");
    try {
      // A lost write response may rotate the cookie without delivering its new CSRF body.
      const session = await dashboardApi<LoginSuccess>("/session", {
        signal: controller.current.signal,
      });
      if (!alive.current || version !== loadVersion.current) return;
      if (session.user.id !== userId) {
        window.dispatchEvent(new Event("orilla-session-expired"));
        return;
      }
      setCsrf(session.csrf);
      const value = await dashboardApi<Status>("/mfa", {
        signal: controller.current.signal,
      });
      if (!alive.current || version !== loadVersion.current) return;
      setStatus(value);
      if (value.enabled) {
        setEnrollment(null);
        setMode((current) => (current === "enroll" ? null : current));
        setPassword("");
        setProof("");
      }
    } catch (cause) {
      if (alive.current && version === loadVersion.current)
        setError((cause as Error).message);
    } finally {
      if (alive.current && version === loadVersion.current) setLoading(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      operation.current++;
      controller.current.abort();
    };
  }, [userId]);
  function start(value: Mode) {
    operation.current++;
    setMode(value);
    setEnrollment(null);
    setPassword("");
    setProof("");
    setError("");
    setNotice("");
  }
  async function cancel() {
    const pending = enrollment;
    operation.current++;
    setMode(null);
    setEnrollment(null);
    setPassword("");
    setProof("");
    setBusy(false);
    setError("");
    if (pending)
      try {
        await dashboardApi("/mfa/enrollment/" + pending.id, {
          ...json("DELETE"),
          signal: controller.current.signal,
        });
      } catch (cause) {
        if (alive.current) setError((cause as Error).message);
      }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || loading || !mode) return;
    const intent = mode,
      token = ++operation.current;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (intent === "enroll" && !enrollment) {
        const result = await dashboardApi<Enrollment>("/mfa/enrollment", {
          ...json("POST", { password }),
          signal: controller.current.signal,
        });
        if (!alive.current || token !== operation.current) return;
        setEnrollment(result);
        setPassword("");
        setProof("");
        return;
      }
      const result = await dashboardApi<{
        csrf: string;
        recovery_codes?: string[];
      }>(
        intent === "enroll"
          ? "/mfa/enrollment/confirm"
          : intent === "rotate"
            ? "/mfa/recovery-codes"
            : "/mfa",
        {
          ...json(
            intent === "disable" ? "DELETE" : "POST",
            intent === "enroll"
              ? { id: enrollment!.id, code: proof }
              : { password, code: proof },
          ),
          signal: controller.current.signal,
        },
      );
      if (!alive.current || token !== operation.current) return;
      setCsrf(result.csrf);
      setEnrollment(null);
      setMode(null);
      setPassword("");
      setProof("");
      if (result.recovery_codes) {
        setCodes(result.recovery_codes);
        setSaved(false);
        setStatus((value) => ({
          ...value!,
          enabled: true,
          recovery_codes_remaining: result.recovery_codes!.length,
        }));
      } else {
        setStatus((value) => ({
          ...value!,
          enabled: false,
          recovery_codes_remaining: 0,
        }));
        setNotice(
          "Two-step authentication disabled. Your other sessions have ended.",
        );
      }
    } catch (cause) {
      if (alive.current && token === operation.current)
        setError(
          (cause as Error).message +
            " If you did not receive confirmation, refresh the status; the change may have completed.",
        );
    } finally {
      if (alive.current && token === operation.current) setBusy(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      if (alive.current)
        setNotice("Codes copied. Keep them somewhere private.");
    } catch {
      if (alive.current)
        setNotice("Could not copy. Select and copy the field contents.");
    }
  }
  const disabled = loading || busy || codes.length > 0;
  return (
    <section className="admin-section" aria-labelledby="account-mfa-title">
      <h2 id="account-mfa-title">Two-step authentication</h2>
      {loading && <p role="status">Loading account security…</p>}
      {status && (
        <p>
          {status.enabled ? "Enabled" : "Disabled"}.{" "}
          {status.enabled
            ? `${status.recovery_codes_remaining} recovery codes available.`
            : "Add a code from your app alongside your password when signing in."}
        </p>
      )}
      {status && !status.available && (
        <p>
          The MFA encryption key is not configured. Contact your administrator.
          If MFA is already enabled, you can use your recovery codes.
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      <button
        className="text-button account-link"
        disabled={disabled}
        onClick={() => void load()}
      >
        Refresh status
      </button>
      {status && !mode && !codes.length && (
        <div className="stack-form">
          {status.enabled ? (
            <>
              <button
                className="secondary"
                disabled={disabled}
                onClick={() => start("rotate")}
              >
                Generate new codes
              </button>
              <button
                className="text-button account-link"
                disabled={disabled}
                onClick={() => start("disable")}
              >
                Disable
              </button>
            </>
          ) : (
            <button
              className="secondary"
              disabled={disabled || !status.available}
              onClick={() => start("enroll")}
            >
              Enable two-step authentication
            </button>
          )}
        </div>
      )}
      {mode && (
        <form
          className="stack-form"
          aria-label="Set up two-step authentication"
          onSubmit={submit}
        >
          {mode === "disable" && (
            <p>
              You will no longer need a second factor to sign in. Confirm with
              your password and a current code. Your other sessions will end.
            </p>
          )}
          {enrollment ? (
            <>
              <p>
                Scan the QR code with your app or enter the key manually. Setup
                expires in 10 minutes. Confirm a code to enable it.
              </p>
              <img
                className="mfa-qr"
                src={enrollment.qr_data_url}
                width={224}
                height={224}
                alt="QR code for your authenticator app"
              />
              <label>
                Setup key
                <input
                  readOnly
                  autoComplete="off"
                  spellCheck={false}
                  value={enrollment.secret}
                />
              </label>
              <label>
                App code
                <input
                  autoFocus
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  value={proof}
                  disabled={busy}
                  onChange={(e) => setProof(e.target.value)}
                />
              </label>
            </>
          ) : (
            <>
              <label>
                Current password
                <input
                  autoFocus
                  type="password"
                  autoComplete="current-password"
                  required
                  maxLength={256}
                  value={password}
                  disabled={busy}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
              {mode !== "enroll" && (
                <label>
                  Authentication or recovery code
                  <input
                    autoComplete="one-time-code"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    maxLength={64}
                    value={proof}
                    disabled={busy}
                    onChange={(e) => setProof(e.target.value)}
                  />
                </label>
              )}
            </>
          )}
          <button
            className={mode === "disable" ? "danger" : "primary"}
            disabled={busy || loading}
          >
            {busy
              ? "Processing…"
              : mode === "enroll"
                ? enrollment
                  ? "Confirm activation"
                  : "Create setup"
                : mode === "rotate"
                  ? "Replace codes"
                  : "Confirm deactivation"}
          </button>
          <button
            type="button"
            className="text-button account-link"
            disabled={busy}
            onClick={() => void cancel()}
          >
            Cancel setup
          </button>
        </form>
      )}
      {codes.length > 0 && (
        <div className="secret-panel mfa-recovery">
          <h3>Save your recovery codes</h3>
          <p>
            These appear only once. Use each code with your password if you lose
            access to your app. Previous codes no longer work. Store these
            somewhere private before continuing.
          </p>
          <label>
            Recovery codes
            <textarea
              readOnly
              rows={10}
              autoComplete="off"
              spellCheck={false}
              value={codes.join("\n")}
            />
          </label>
          <div className="scope-options mfa-recovery-ack">
            <label>
              <input
                type="checkbox"
                checked={saved}
                onChange={(e) => setSaved(e.target.checked)}
              />
              I saved my codes
            </label>
          </div>
          <div className="stack-form">
            <button className="secondary" onClick={() => void copy()}>
              Copy codes
            </button>
            <button
              className="primary"
              disabled={!saved}
              onClick={() => {
                setCodes([]);
                setSaved(false);
                void load();
              }}
            >
              Close codes
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
