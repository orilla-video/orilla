import type { AssetSettings } from "../contracts/mux.js";
import type { InputFile } from "./assets/inputs.js";
export type AssetStatus =
  | "uploading"
  | "processing"
  | "ready"
  | "errored"
  | "deleting"
  | "deleted";
export interface Variant {
  name: string;
  width: number;
  height: number;
  bandwidth: number;
  frameRate?: number;
  normalizedFrameRate?: 30 | 60;
}
export interface MediaOutput {
  inputFile?: InputFile;
  directory: string;
  files: string[];
  duration: number;
  variants: Variant[];
  hasAudio: boolean;
  audioChannels: number;
}
export interface Asset {
  test?: boolean;
  test_expires_at: Date | null;
  media_tracks?: Array<Record<string, unknown>>;
  input_info?: import("./assets/inputs.js").StoredInputInfo[];
  media_type?: "video" | "audio";
  source_asset_id: string | null;
  clip_spec: {
    source_key: string;
    start_time: number;
    end_time: number;
  } | null;
  max_resolution_tier?: AssetSettings["max_resolution_tier"];
  id: string;
  tenant_id: string;
  playback_id: string;
  title: string;
  filename: string;
  status: AssetStatus;
  processing_token?: string | null;
  processing_started_at?: Date | null;
  generation: number;
  source_key: string;
  source_size: string;
  source_reserved_bytes?: string;
  compat_settings: AssetSettings;
  mux_managed: boolean;
  meta?: AssetSettings["meta"];
  thumbnail_time?: number;
  passthrough?: string;
  source_url: string | null;
  source_ingested_at: Date | null;
  output_prefix: string | null;
  output_files: string[];
  variants: Variant[];
  duration: number | null;
  error_code: string | null;
  created_at: Date;
}
export interface Upload {
  track_id?: string | null;
  track_generation?: number | null;
  filename?: string | null;
  fingerprint?: string | null;
  id: string;
  tenant_id: string;
  asset_id: string;
  s3_id: string | null;
  object_key: string;
  status: string;
  size_bytes: string;
  expires_at: Date;
}
