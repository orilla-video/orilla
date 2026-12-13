import type { SubviewBreakdownRow } from "../../../../../packages/sdk/src/data-subviews";
import {
  formatSubviewTime,
  subviewGroupLabel,
  subviewPercent,
} from "./data-subview-format";

export function BreakdownTable({
  rows,
  keys,
  caption = "Playing time distribution",
}: {
  rows: SubviewBreakdownRow[];
  keys: readonly string[];
  caption?: string;
}) {
  return rows.length > 0 ? (
    <div
      className="analytics-table-wrap"
      tabIndex={0}
      aria-label="Scroll distribution"
    >
      <table className="analytics-table subview-distribution">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th>Group</th>
            <th>Playing time</th>
            <th>Share of time</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.breakdown_value}>
              <th scope="row">{subviewGroupLabel(row, keys)}</th>
              <td>{formatSubviewTime(row.metric_value)}</td>
              <td>
                {row.orilla.percentage === null
                  ? "—"
                  : subviewPercent.format(row.orilla.percentage)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : null;
}
