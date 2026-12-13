import { useState } from "react";

export function Header({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <header className="page-heading">
      <div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
    </header>
  );
}
export function Notice({ error }: { error: string }) {
  return error ? (
    <p className="error notice" role="alert">
      {error}
    </p>
  ) : null;
}
export function Confirm({
  label,
  question,
  onConfirm,
  disabled = false,
}: {
  label: string;
  question: string;
  onConfirm: () => Promise<void>;
  disabled?: boolean;
}) {
  const [confirm, setConfirm] = useState(false);
  return confirm ? (
    <span className="inline-confirm">
      <span>{question}</span>
      <button
        className="danger"
        disabled={disabled}
        onClick={() => void onConfirm().then(() => setConfirm(false))}
      >
        Confirm
      </button>
      <button
        className="secondary"
        onClick={() => setConfirm(false)}
        disabled={disabled}
      >
        Cancel
      </button>
    </span>
  ) : (
    <button
      className="text-button"
      disabled={disabled}
      onClick={() => setConfirm(true)}
    >
      {label}
    </button>
  );
}
export function Secret({
  title,
  value,
  onDismiss,
}: {
  title: string;
  value: string;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false),
    [error, setError] = useState("");
  return (
    <section className="secret-panel" aria-label={title}>
      <h2>{title}</h2>
      <p>Save it now. This value appears only once.</p>
      <textarea readOnly aria-label={title} value={value} rows={3} />
      <div className="form-actions">
        <button
          className="secondary"
          onClick={() => {
            navigator.clipboard
              .writeText(value)
              .then(() => setCopied(true))
              .catch(() => setError("Select the text and copy it manually."));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
        <button className="text-button" onClick={onDismiss}>
          I saved it
        </button>
      </div>
      {error && <p role="status">{error}</p>}
    </section>
  );
}
