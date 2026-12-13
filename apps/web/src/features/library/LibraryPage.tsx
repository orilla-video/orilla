import { useEffect, useState } from "react";
import { useNavigate, useParams, useLocation } from "react-router";
import { Workspace } from "./Library";
import { api } from "../../shared/api/asset-client";
import { useWorkspaceChrome } from "../../app/WorkspaceProvider";
import { assetPath, workspacePath } from "../../app/paths";
import type { Asset } from "../../../../../packages/contracts/library";

type LibraryResult = { data: Asset[]; nextCursor?: string | null };
export function LibraryPage() {
  const chrome = useWorkspaceChrome(),
    navigate = useNavigate(),
    { assetId } = useParams(),
    location = useLocation();
  const { organizationId, environmentId, organization, setActive } = chrome;
  const [result, setResult] = useState<
      (LibraryResult & { environmentId: string }) | null
    >(null),
    [error, setError] = useState(""),
    [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setResult(null);
    setError("");
    void api<LibraryResult>(`session:${environmentId}`, "/v1/assets", {
      signal: controller.signal,
    })
      .then((data) => {
        if (!controller.signal.aborted) setResult({ ...data, environmentId });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [environmentId, attempt]);
  if (!result || result.environmentId !== environmentId)
    return (
      <main className="main">
        {error ? (
          <div role="alert">
            <p>{error}</p>
            <button onClick={() => setAttempt((n) => n + 1)}>
              Retry loading
            </button>
          </div>
        ) : (
          <p role="status">Loading library…</p>
        )}
      </main>
    );
  return (
    <Workspace
      key={environmentId}
      {...chrome}
      apiKey={`session:${environmentId}`}
      initial={result}
      canWrite={organization?.role !== "viewer"}
      onActivity={setActive}
      selectedAssetId={assetId ?? null}
      onSelectAsset={(id) =>
        navigate(
          (id
            ? assetPath(organizationId, environmentId, id)
            : workspacePath(organizationId, environmentId)) + location.search,
        )
      }
      onAnalytics={(asset) =>
        navigate(
          workspacePath(organizationId, environmentId, "analytics") +
            "?" +
            new URLSearchParams({ video: asset.id, title: asset.title }),
        )
      }
    />
  );
}
