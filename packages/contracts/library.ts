import type { AssetSettings } from "./mux.js";

/** Wire-facing library record shared by the native HTTP API and browser UI. */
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
export interface AssetProcessing {
  phase: "queued" | "running" | "recovering";
  checked_at: string;
  last_update_at: string | null;
}
export interface Asset {
  id: string;
  title: string;
  filename: string;
  status: AssetStatus;
  processing?: AssetProcessing | null;
  generation: number;
  playback_id: string;
  duration: number | null;
  source_size: string;
  created_at: string | Date;
  error_code: string | null;
  variants: Variant[];
  media_type?: "video" | "audio";
  test?: boolean;
  test_expires_at?: string | Date | null;
  source_asset_id?: string | null;
  max_resolution_tier?: AssetSettings["max_resolution_tier"];
  normalize_audio?: boolean;
  thumbnail_time?: number;
  meta?: AssetSettings["meta"];
  passthrough?: string;
}
