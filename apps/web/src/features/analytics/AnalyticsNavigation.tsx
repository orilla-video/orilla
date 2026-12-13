import type { AnalyticsWorkspace } from "./types";

export function AnalyticsNavigation({
  workspaceView,
  showWorkspace,
}: {
  workspaceView: AnalyticsWorkspace;
  showWorkspace: (view: AnalyticsWorkspace) => void;
}) {
  return (
    <>
      {" "}
      <nav className="analytics-navigation" aria-label="Analytics sections">
        {(
          [
            ["overview", "Overview"],
            ["views", "Views"],
            ["engagement", "Content"],
            ["analysis", "Compare metrics"],
            ["alerts", "Alerts"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-current={
              workspaceView === key ||
              (key === "views" && workspaceView === "errors") ||
              (key === "engagement" && workspaceView === "subviews")
                ? "page"
                : undefined
            }
            onClick={() => showWorkspace(key)}
          >
            {label}
          </button>
        ))}
      </nav>
      {["views", "errors"].includes(workspaceView) && (
        <nav className="analytics-subnavigation" aria-label="Explore views">
          <button
            aria-current={workspaceView === "views" ? "page" : undefined}
            onClick={() => showWorkspace("views")}
          >
            Playback history
          </button>
          <button
            aria-current={workspaceView === "errors" ? "page" : undefined}
            onClick={() => showWorkspace("errors")}
          >
            Playback errors
          </button>
        </nav>
      )}
      {["engagement", "subviews"].includes(workspaceView) && (
        <nav className="analytics-subnavigation" aria-label="Analyze content">
          <button
            aria-current={workspaceView === "engagement" ? "page" : undefined}
            onClick={() => showWorkspace("engagement")}
          >
            Engagement map
          </button>
          <button
            aria-current={workspaceView === "subviews" ? "page" : undefined}
            onClick={() => showWorkspace("subviews")}
          >
            Quality and mode
          </button>
        </nav>
      )}
      {["annotations", "exports", "configuration"].includes(workspaceView) && (
        <div className="analytics-tool-heading">
          <h2>
            {workspaceView === "annotations"
              ? "Annotations"
              : workspaceView === "exports"
                ? "Export views"
                : "Analytics settings"}
          </h2>
          <button
            className="text-button"
            onClick={() => showWorkspace("overview")}
          >
            Back to overview
          </button>
        </div>
      )}
    </>
  );
}
