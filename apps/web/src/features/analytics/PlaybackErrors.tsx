import type { DataError } from "../../../../../packages/sdk/src/data";
import { count, measured } from "./formatters";

export function PlaybackErrors({
  errors,
  hidden,
  onInspect,
}: {
  errors: DataError[];
  hidden: boolean;
  onInspect: (errorId: number) => void;
}) {
  return (
    <section className="analytics-section" hidden={hidden}>
      <h2>Playback errors</h2>
      {errors.length === 0 ? (
        <p>There are no errors recorded in this period.</p>
      ) : (
        <ul className="analytics-errors">
          {errors.map((error) => (
            <li key={error.id}>
              <div>
                <strong>
                  {error.message ||
                    "Error " + (error.player_error_code ?? "no code")}
                </strong>
                <span>
                  {count.format(error.count)} views ·{" "}
                  {measured(error.percentage, "ratio")} ·{" "}
                  {error.severity === "warning"
                    ? "Warning"
                    : error.business_exception === "true"
                      ? "Business exception"
                      : "Error"}
                </span>
              </div>
              <button
                className="text-button"
                onClick={() => {
                  onInspect(error.id);
                }}
              >
                View playbacks with this error
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="analytics-help">
        Warnings and business exceptions do not count as operational failures.
        Detail data is retained for 30 days.
      </p>
    </section>
  );
}
