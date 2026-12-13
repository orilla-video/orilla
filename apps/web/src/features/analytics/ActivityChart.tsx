import { useId } from "react";
import { count, measured } from "./formatters";

export function ActivityChart({
  points,
  clock,
}: {
  points: Array<[string, number | null, number]>;
  clock: Intl.DateTimeFormat;
}) {
  const id = useId(),
    maximum = Math.max(1, ...points.map((point) => point[1] ?? 0)),
    width = 640,
    height = 140,
    step = width / Math.max(1, points.length);
  return (
    <>
      <figure className="analytics-chart">
        <p className="analytics-help">
          Scale: 0 to {count.format(maximum)} views per interval
        </p>
        <svg
          viewBox={`0 0 ${width} ${height + 24}`}
          role="img"
          aria-labelledby={id}
        >
          <title id={id}>
            Views per interval. Exact values are available in the data table.
          </title>
          <line x1="0" y1={height} x2={width} y2={height} />
          {points.map(([date, value], i) =>
            value === null ? null : (
              <rect
                key={date}
                x={i * step + 1}
                y={height - (value / maximum) * height}
                width={Math.max(1, step - 2)}
                height={(value / maximum) * height}
              >
                <title>
                  {clock.format(Date.parse(date))}: {count.format(value)} views
                </title>
              </rect>
            ),
          )}
        </svg>
        <figcaption>
          <span>{points[0] ? clock.format(Date.parse(points[0][0])) : ""}</span>
          <span>
            {points.at(-1) ? clock.format(Date.parse(points.at(-1)![0])) : ""}
          </span>
        </figcaption>
      </figure>
      <details className="analytics-chart-values">
        <summary>View interval data</summary>
        <div className="analytics-table-wrap">
          <table className="analytics-table" aria-label="Views per interval">
            <thead>
              <tr>
                <th>Interval</th>
                <th>Views</th>
              </tr>
            </thead>
            <tbody>
              {points.map(([date, value]) => (
                <tr key={date}>
                  <td>{clock.format(Date.parse(date))}</td>
                  <td>{measured(value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}
