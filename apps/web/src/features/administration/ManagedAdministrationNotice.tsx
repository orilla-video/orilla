import type { AdministrationCapabilities } from "../../app/SessionProvider";
export function ManagedAdministrationNotice({
  policy,
  error,
  retry,
}: {
  policy: AdministrationCapabilities | null;
  error: string;
  retry: () => void;
}) {
  if (error)
    return (
      <div>
        <p className="error" role="alert">
          {error}
        </p>
        <button className="secondary" onClick={retry}>
          Retry permissions
        </button>
      </div>
    );
  if (!policy) return <p role="status">Checking administration permissions…</p>;
  if (policy.mode === "managed")
    return <p className="field-help">Managed by your service provider.</p>;
  return null;
}
