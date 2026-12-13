export interface UsageAuxiliaryIngest {
  accepted_bytes: string;
  accepted_sources: number;
  audio_sources: number;
  text_sources: number;
  known_audio_duration_ms: string | null;
  known_audio_duration_sources: number;
  unknown_audio_duration_sources: number;
  tracks_without_history: number;
}
export interface UsageIngest {
  accepted_bytes: string;
  accepted_sources: number;
  known_duration_ms: string | null;
  known_duration_sources: number;
  unknown_duration_sources: number;
  assets_without_history: number;
}
export interface UsageExportQuery {
  schema?: "v1" | "v2" | "v3";
  assetId?: string;
  timeframe?: readonly (string | number)[];
}
export interface UsageQuery {
  page?: number;
  limit?: number;
  assetId?: string;
  timeframe?: readonly (string | number)[];
}
export interface UsageDelivery {
  confirmed_bytes: string;
  completed_requests: number;
  incomplete_requests: number;
  pending_requests: number;
  known_duration_ms: string | null;
  unknown_duration_requests: number;
}
export interface UsageStorage {
  observed_bytes: string | null;
  status: "pending" | "scanning" | "complete" | "partial" | "error";
  started_at: string | null;
  finished_at: string | null;
  stale: boolean;
  error: string | null;
}
export interface UsageAsset {
  auxiliary_ingest?: UsageAuxiliaryIngest;
  ingest?: UsageIngest;
  asset_id: string;
  title: string;
  status: string;
  storage: UsageStorage;
  delivery: UsageDelivery;
}
export interface UsageResponse {
  data: {
    auxiliary_ingest?: UsageAuxiliaryIngest;
    ingest?: UsageIngest;
    storage: {
      observed_bytes: string | null;
      measured_assets: number;
      unknown_assets: number;
      stale_assets: number;
      error_assets: number;
    };
    delivery: UsageDelivery;
    assets: UsageAsset[];
  };
  page: number;
  limit: number;
  total_row_count: number;
  timeframe: [number, number];
  policy: {
    measurement: "server-response-flush";
    storage: "last-paged-observation";
    storage_refresh_minutes: number;
    ingest?: {
      measurement: "accepted-primary-source";
      duration: "source-probe-at-ready-publication";
      retention_days: number;
      excluded: string[];
      history_coverage: string;
    };
    auxiliary_ingest?: {
      measurement: "accepted-auxiliary-source";
      duration: "audio-source-probe-at-ready-publication";
      text_duration: "not-applicable";
      retention_days: number;
      excluded: string[];
      history_coverage: string;
    };
    max_receipts: number;
    max_assets: number;
    private_mux_billing_parity: false;
  };
}
