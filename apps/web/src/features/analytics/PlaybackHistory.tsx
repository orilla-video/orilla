import type {
  DataEnvelope,
  DataView,
} from "../../../../../packages/sdk/src/data";
import { count, measured, viewResult } from "./formatters";

export function PlaybackHistory({
  views,
  errorId,
  page,
  loading,
  hidden,
  clock,
  setPage,
  onClearError,
  onInspect,
}: {
  views: DataEnvelope<DataView[]>;
  errorId: number | null;
  page: number;
  loading: boolean;
  hidden: boolean;
  clock: Intl.DateTimeFormat;
  setPage: React.Dispatch<React.SetStateAction<number>>;
  onClearError: () => void;
  onInspect: (id: string, trigger: HTMLElement) => void;
}) {
  return (
    <section
      className="analytics-section"
      aria-labelledby="analytics-views-title"
      hidden={hidden}
    >
      <div className="analytics-section-heading">
        <h2 id="analytics-views-title">
          {errorId === null ? "Views" : "Views with this error"}
        </h2>
        {errorId !== null && (
          <button
            className="text-button"
            onClick={() => {
              onClearError();
            }}
          >
            View all playbacks
          </button>
        )}
        <span>{count.format(views.total_row_count ?? 0)} results</span>
      </div>
      <div className="analytics-table-wrap">
        <table className="analytics-table">
          <thead>
            <tr>
              <th>Video</th>
              <th>Start</th>
              <th>Watch time</th>
              <th>Outcome</th>
              <th>
                <span className="sr-only">Details</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {views.data.map((view) => (
              <tr key={view.id}>
                <td>
                  <strong>{view.video_title || "Untitled"}</strong>
                  <small>{view.video_id}</small>
                </td>
                <td>
                  {view.view_start
                    ? clock.format(Date.parse(view.view_start))
                    : "—"}
                </td>
                <td>{measured(view.watch_time, "ms")}</td>
                <td>{viewResult(view)}</td>
                <td>
                  <button
                    className="text-button"
                    aria-label={
                      "View playback for " + (view.video_title || "Untitled")
                    }
                    onClick={(e) => {
                      onInspect(view.id, e.currentTarget);
                    }}
                  >
                    View details
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {views.data.length === 0 && (
        <p>There are no views matching this filter.</p>
      )}
      <div className="analytics-pagination">
        <button
          className="secondary"
          disabled={page === 1 || loading}
          onClick={() => setPage((n) => n - 1)}
        >
          Previous page
        </button>
        <span>Page {page}</span>
        <button
          className="secondary"
          disabled={page * 25 >= (views.total_row_count ?? 0) || loading}
          onClick={() => setPage((n) => n + 1)}
        >
          Next page
        </button>
      </div>
    </section>
  );
}
