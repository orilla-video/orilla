import { useId } from "react";
export function TestMode({
  value,
  onChange,
  disabled = false,
  locked = false,
  unverified = false,
}: {
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  locked?: boolean;
  unverified?: boolean;
}) {
  const help = useId();
  return (
    <div className="creation-option">
      <label>
        <input
          type="checkbox"
          checked={value}
          onChange={(e) => onChange(e.target.checked)}
          disabled={disabled || locked}
          aria-describedby={help}
        />
        Create as test
      </label>
      <p id={help} className="field-help">
        {unverified ? (
          "Verify the mode with “Resume” or choose “Upload another file”."
        ) : (
          <>
            {locked && "This upload's mode is preserved. "}Up to 10 seconds;
            Orilla watermark if it contains video. Scheduled for deletion after
            24 hours. Leave unchecked for permanent content.
          </>
        )}
      </p>
    </div>
  );
}
export function TestAssetNotice({
  enabled,
  expiresAt,
}: {
  enabled?: boolean;
  expiresAt?: Date | string | null;
}) {
  if (!enabled) return null;
  const expiry = expiresAt ? new Date(expiresAt) : null,
    known = expiry !== null && Number.isFinite(expiry.getTime());
  return (
    <p className="field-help">
      <strong>Test content</strong>
      <br />
      Up to 10 seconds; Orilla watermark if it contains video.
      <br />
      {known ? (
        <>
          <span>Expires: </span>
          <time dateTime={expiry.toISOString()}>
            {new Intl.DateTimeFormat("en-US", {
              dateStyle: "medium",
              timeStyle: "short",
              timeZone: "UTC",
            }).format(expiry)}{" "}
            UTC
          </time>
          . Deletion is automatic and may take time.
        </>
      ) : (
        "Expiration unavailable. Deletion follows the test time limit."
      )}
    </p>
  );
}
