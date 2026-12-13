import type {
  DataEnvelope,
  DataError,
  DataOverall,
  DataView,
} from "../../../../../packages/sdk/src/data";

export type AnalyticsWorkspace =
  | "overview"
  | "views"
  | "errors"
  | "engagement"
  | "subviews"
  | "analysis"
  | "alerts"
  | "annotations"
  | "exports"
  | "configuration";

export type Overview = {
  views: DataEnvelope<DataView[]>;
  errors: DataError[];
  series: Array<[string, number | null, number]>;
  metrics: Record<string, DataOverall>;
  updated: number;
};
export type VideoOption = { value: string; display_value?: string | null };
