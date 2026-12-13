import type { DataRequest } from "./data.js";
import type { RequestOptions } from "./types.js";

export interface Annotation {
  id: string;
  /** UTC ISO date-time; input uses Unix seconds. */
  date: string;
  note: string;
  /** Customer label, not an authorization scope or environment identifier. */
  sub_property_id: string | null;
  orilla: { version: number; created_at: string; updated_at: string };
}
export interface AnnotationInput {
  date: number;
  note: string;
  sub_property_id?: string;
}
export interface AnnotationCreateInput extends AnnotationInput {
  request_id?: string;
}
export interface AnnotationUpdateInput extends AnnotationInput {
  version?: number;
}
export interface AnnotationQuery {
  timeframe?: readonly [number, number] | readonly [string];
  page?: number;
  limit?: number;
  order_direction?: "asc" | "desc";
}
export interface AnnotationList {
  data: Annotation[];
  total_row_count: number;
  timeframe?: number[];
}
function resourceId(value: string) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw new TypeError("Invalid annotation ID.");
  return value;
}
export function createAnnotationResources(request: DataRequest) {
  return {
    annotations: {
      list: (query?: AnnotationQuery, options?: RequestOptions) => {
        const { timeframe, ...rest } = query ?? {};
        return request<AnnotationList>(
          "GET",
          "data/v1/annotations",
          undefined,
          options,
          { ...rest, ...(timeframe ? { "timeframe[]": timeframe } : {}) },
          true,
        );
      },
      retrieve: (id: string, options?: RequestOptions) =>
        request<Annotation>(
          "GET",
          "data/v1/annotations/" + resourceId(id),
          undefined,
          options,
        ),
      /** Reuse request_id and the initial body after a lost creation response. */
      create: (body: AnnotationCreateInput, options?: RequestOptions) =>
        request<Annotation>("POST", "data/v1/annotations", body, options),
      /** Full note/date input; optional owned version prevents stale overwrites. Omitted subproperty is preserved; empty clears it. */
      update: (
        id: string,
        body: AnnotationUpdateInput,
        options?: RequestOptions,
      ) =>
        request<Annotation>(
          "PATCH",
          "data/v1/annotations/" + resourceId(id),
          body,
          options,
        ),
      delete: (id: string, version?: number, options?: RequestOptions) =>
        request<void>(
          "DELETE",
          "data/v1/annotations/" + resourceId(id),
          undefined,
          options,
          version === undefined ? undefined : { version },
        ),
    },
  };
}
