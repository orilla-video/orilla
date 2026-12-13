import { useEffect, useState } from "react";
import { dashboardApi, json } from "../../shared/api/dashboard-client";
import { Notice } from "./Controls";
import { useAction } from "./useAction";

type Quotas = {
  max_source_bytes?: string | null;
  source_bytes_reserved?: string;
  max_derived_bytes?: string | null;
  derived_bytes_reserved?: string | null;
  derived_baseline_missing?: string;
  max_assets: number | null;
  max_active_ingests: number | null;
  retained_assets: number;
  active_ingests: number;
};

export function EnvironmentQuotas({
  environmentId,
  canEdit,
  managed = false,
}: {
  environmentId: string;
  canEdit: boolean;
  managed?: boolean;
}) {
  const [data, setData] = useState<Quotas>();
  const [maxSourceGiB, setMaxSourceGiB] = useState("");
  const [maxDerivedGiB, setMaxDerivedGiB] = useState("");
  const [maxAssets, setMaxAssets] = useState("");
  const [maxIngests, setMaxIngests] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [saved, setSaved] = useState(false);
  const action = useAction();
  const path = `/environments/${environmentId}/quotas`;
  useEffect(() => {
    let current = true;
    setLoading(true);
    setLoadError("");
    void dashboardApi<{ data: Quotas }>(path)
      .then(({ data: result }) => {
        if (!current) return;
        setData(result);
        setMaxSourceGiB(
          result.max_source_bytes == null
            ? ""
            : String(Number(result.max_source_bytes) / 1024 ** 3),
        );
        setMaxDerivedGiB(
          result.max_derived_bytes == null
            ? ""
            : String(Number(result.max_derived_bytes) / 1024 ** 3),
        );
        setMaxAssets(result.max_assets?.toString() ?? "");
        setMaxIngests(result.max_active_ingests?.toString() ?? "");
      })
      .catch((error: Error) => {
        if (current) setLoadError(error.message);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [path, attempt]);
  if (loading) return <p role="status">Loading environment limits…</p>;
  if (loadError)
    return (
      <div>
        <Notice error={loadError} />
        <button className="secondary" onClick={() => setAttempt(attempt + 1)}>
          Retry loading limits
        </button>
      </div>
    );
  if (!data) return null;
  const sourceBudgetAvailable = Object.hasOwn(data, "max_source_bytes");
  const sourceHelp = `source-quota-help-${environmentId}`;
  const derivedBudgetAvailable = Object.hasOwn(data, "max_derived_bytes");
  const derivedReady = data.derived_baseline_missing === "0";
  const derivedHelp = `derived-quota-help-${environmentId}`;
  return (
    <section className="admin-section" aria-label="Environment usage limits">
      <h3>Usage limits</h3>
      <p>
        {data.retained_assets.toLocaleString("en-US")} retained videos ·{" "}
        {data.active_ingests.toLocaleString("en-US")} active uploads and imports
      </p>
      {sourceBudgetAvailable && (
        <p>
          {BigInt(data.source_bytes_reserved ?? "0").toLocaleString("en-US")}{" "}
          source bytes reserved
        </p>
      )}
      {derivedBudgetAvailable && (
        <p>
          {derivedReady && data.derived_bytes_reserved != null
            ? `${BigInt(data.derived_bytes_reserved).toLocaleString("en-US")} derived bytes reserved`
            : `Derived inventory incomplete: ${BigInt(data.derived_baseline_missing ?? "0").toLocaleString("en-US")} videos awaiting a complete inventory. Reserved bytes are unknown.`}
        </p>
      )}
      <p className="field-help">
        Waiting direct uploads reserve a place. Clips and audio assets count as
        videos. Deleted videos release their place after cleanup.
      </p>
      {canEdit ? (
        <form
          className="inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            setSaved(false);
            void action.run(async () => {
              const result = await dashboardApi<{ data: Quotas }>(
                path,
                json("PUT", {
                  ...(sourceBudgetAvailable
                    ? {
                        max_source_bytes:
                          maxSourceGiB === ""
                            ? null
                            : Math.round(Number(maxSourceGiB) * 1024 ** 3),
                      }
                    : {}),
                  ...(derivedBudgetAvailable &&
                  (derivedReady ||
                    (data.max_derived_bytes != null && maxDerivedGiB === ""))
                    ? {
                        max_derived_bytes:
                          maxDerivedGiB === ""
                            ? null
                            : Math.round(Number(maxDerivedGiB) * 1024 ** 3),
                      }
                    : {}),
                  max_assets: maxAssets === "" ? null : Number(maxAssets),
                  max_active_ingests:
                    maxIngests === "" ? null : Number(maxIngests),
                }),
              );
              setData(result.data);
              setSaved(true);
            });
          }}
        >
          <label>
            Maximum retained videos
            <input
              type="number"
              min={0}
              max={1000000000}
              step={1}
              value={maxAssets}
              placeholder="Unlimited"
              disabled={action.busy}
              onChange={(event) => {
                setMaxAssets(event.target.value);
                setSaved(false);
              }}
              aria-describedby={`quota-help-${environmentId}`}
            />
          </label>
          <label>
            Maximum active uploads and imports
            <input
              type="number"
              min={0}
              max={1000000}
              step={1}
              value={maxIngests}
              placeholder="Unlimited"
              disabled={action.busy}
              onChange={(event) => {
                setMaxIngests(event.target.value);
                setSaved(false);
              }}
              aria-describedby={`quota-help-${environmentId}`}
            />
          </label>
          {sourceBudgetAvailable && (
            <label>
              Maximum source budget (GiB)
              <input
                type="number"
                min={0}
                max={Number.MAX_SAFE_INTEGER / 1024 ** 3}
                step="any"
                value={maxSourceGiB}
                placeholder="Unlimited"
                disabled={action.busy}
                onChange={(event) => {
                  setMaxSourceGiB(event.target.value);
                  setSaved(false);
                }}
                aria-describedby={sourceHelp}
              />
            </label>
          )}
          {derivedBudgetAvailable && (
            <label>
              Maximum derived file budget (GiB)
              <input
                type="number"
                min={0}
                max={Number.MAX_SAFE_INTEGER / 1024 ** 3}
                step="any"
                value={maxDerivedGiB}
                placeholder="Unlimited"
                disabled={action.busy || !derivedReady}
                onChange={(event) => {
                  setMaxDerivedGiB(event.target.value);
                  setSaved(false);
                }}
                aria-describedby={derivedHelp}
              />
            </label>
          )}
          {derivedBudgetAvailable &&
            !derivedReady &&
            data.max_derived_bytes != null && (
              <button
                type="button"
                className="secondary"
                disabled={action.busy || maxDerivedGiB === ""}
                onClick={() => {
                  setMaxDerivedGiB("");
                  setSaved(false);
                }}
              >
                Remove derived file limit
              </button>
            )}
          <button className="primary" disabled={action.busy}>
            {action.busy ? "Saving limits…" : "Save limits"}
          </button>
        </form>
      ) : (
        <p>
          Retained videos:{" "}
          {data.max_assets?.toLocaleString("en-US") ?? "Unlimited"}. Active
          uploads and imports:{" "}
          {data.max_active_ingests?.toLocaleString("en-US") ?? "Unlimited"}.
          {sourceBudgetAvailable && (
            <>
              {" "}
              Source budget:{" "}
              {data.max_source_bytes == null
                ? "Unlimited"
                : `${BigInt(data.max_source_bytes).toLocaleString("en-US")} bytes`}
              .
            </>
          )}
          {derivedBudgetAvailable && (
            <>
              {" "}
              Derived file budget:{" "}
              {data.max_derived_bytes == null
                ? "Unlimited"
                : `${BigInt(data.max_derived_bytes).toLocaleString("en-US")} bytes`}
              .
            </>
          )}
        </p>
      )}
      <p className="field-help" id={`quota-help-${environmentId}`}>
        {canEdit
          ? "Leave a limit empty for unlimited. "
          : managed
            ? "Contact your service provider to change limits. "
            : "Contact your administrator to change limits. "}
        Zero blocks new admissions. Existing videos remain available when limits
        are lowered. These limits do not measure disk space or encoding
        capacity.
      </p>
      {sourceBudgetAvailable && (
        <p className="field-help" id={sourceHelp}>
          Sources with an unknown size reserve up to 5 GiB of the available
          budget until their size is confirmed. Source budgets exclude playback
          renditions, auxiliary tracks and temporary files. Physical storage
          capacity requires separate monitoring.
        </p>
      )}
      {derivedBudgetAvailable && (
        <p className="field-help" id={derivedHelp}>
          HLS, images, downloads, masters and auxiliary tracks share this
          budget. Each file retains its highest observed or pending size until
          cleanup; uncertain writes remain reserved. Primary sources and
          temporary files are separate. A complete inventory is required before
          setting a limit.
        </p>
      )}
      <Notice error={action.error} />
      {saved && <p role="status">Environment limits saved.</p>}
    </section>
  );
}
