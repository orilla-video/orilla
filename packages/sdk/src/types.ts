export interface Page {
  page?: number;
  limit?: number;
}
export interface List<T> {
  data: T[];
  total_row_count?: number;
  limit?: number;
  page?: number;
}
export interface RequestOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}
export type Policy = "public" | "signed";
export type MP4Support =
  | "none"
  | "standard"
  | "capped-1080p"
  | "audio-only"
  | "audio-only,capped-1080p";
export interface LegacyMP4File {
  name: string;
  ext: "mp4" | "m4a";
  width?: number;
  height?: number;
  bitrate: number;
  filesize: string;
}
export interface LegacyStaticRenditions {
  status: "preparing" | "ready" | "disabled" | "errored";
  files?: LegacyMP4File[];
}
export type Resolution =
  | "highest"
  | "audio-only"
  | "2160p"
  | "1440p"
  | "1080p"
  | "720p"
  | "540p"
  | "480p"
  | "360p"
  | "270p";
export interface Metadata {
  title?: string;
  creator_id?: string;
  external_id?: string;
}
export interface TextInput {
  url: string;
  type: "text";
  text_type: "subtitles" | "chapters";
  language_code: string;
  name?: string;
  closed_captions?: boolean;
  passthrough?: string;
}
export interface OverlaySettings {
  width?: string;
  height?: string;
  horizontal_align?: "left" | "center" | "right";
  vertical_align?: "top" | "middle" | "bottom";
  horizontal_margin?: string;
  vertical_margin?: string;
  opacity?: string;
}
export interface OverlayInput {
  url: string;
  overlay_settings: OverlaySettings;
}
export interface MediaInput {
  url: string;
  type?: "video" | "audio";
  start_time?: number;
  end_time?: number;
  language_code?: string;
  name?: string;
}
export interface AudioInput {
  url: string;
  type: "audio";
  language_code: string;
  name?: string;
  passthrough?: string;
  closed_captions?: never;
  text_type?: never;
}
export interface StaticRequest {
  resolution: Resolution;
  passthrough?: string;
}
export interface AssetSettings {
  test?: boolean;
  mp4_support?: MP4Support;
  normalize_audio?: boolean;
  master_access?: "none" | "temporary";
  max_resolution_tier?: "1080p" | "1440p" | "2160p";
  playback_policies?: Policy | Policy[];
  static_renditions?: StaticRequest[];
  passthrough?: string;
  meta?: Metadata;
}
export interface CreateAsset extends AssetSettings {
  inputs: [MediaInput, ...(TextInput | OverlayInput)[]];
}
export interface CreateUpload {
  cors_origin: string;
  timeout?: number;
  new_asset_settings?: AssetSettings & {
    inputs?: Array<
      TextInput | OverlayInput | { language_code?: string; name?: string }
    >;
  };
}
export interface UpdateAsset {
  meta?: Metadata;
  passthrough?: string;
  thumbnail_time?: number;
}
export interface PlaybackID {
  id: string;
  policy: Policy;
}
export interface Track {
  id: string;
  type: "video" | "audio" | "text";
  status?: "preparing" | "ready" | "errored";
  duration?: number;
  max_width?: number;
  max_height?: number;
  max_frame_rate?: number;
  max_channels?: number;
  primary?: boolean;
  language_code?: string;
  name?: string;
  text_type?: "subtitles" | "chapters";
  closed_captions?: boolean;
  passthrough?: string;
}
export interface StaticRendition {
  id: string;
  resolution: Resolution;
  name: string;
  ext: "mp4" | "m4a";
  type: "standard" | "advanced";
  status: "preparing" | "ready" | "errored" | "skipped";
  passthrough?: string;
  width?: number;
  height?: number;
  bitrate?: number;
  filesize?: string;
  resolution_tier?: string;
}
export interface Asset {
  test?: boolean;
  mp4_support?: MP4Support;
  id: string;
  status: "preparing" | "ready" | "errored";
  created_at: string;
  duration?: number;
  playback_ids: PlaybackID[];
  tracks?: Track[];
  normalize_audio: boolean;
  max_resolution_tier: "1080p" | "1440p" | "2160p";
  meta?: Metadata;
  passthrough?: string;
  thumbnail_time?: number;
  resolution_tier?: string;
  max_stored_resolution?: string;
  max_stored_frame_rate?: number;
  aspect_ratio?: string;
  static_renditions?:
    | { files: StaticRendition[]; status?: never }
    | LegacyStaticRenditions;
  master_access: "none" | "temporary";
  master?: { status: string; url?: string };
  errors?: { type: string; messages: string[] };
}
export interface InputInfo {
  settings?: Record<string, unknown>;
  file?: { container_format?: string; tracks?: Array<Record<string, unknown>> };
}
export interface Upload {
  id: string;
  status: "waiting" | "asset_created" | "cancelled" | "timed_out" | "errored";
  timeout: number;
  cors_origin: string;
  url?: string;
  asset_id?: string;
  new_asset_settings: AssetSettings & {
    inputs?: Array<
      TextInput | OverlayInput | { language_code?: string; name?: string }
    >;
  };
}
export interface SigningKey {
  id: string;
  created_at: string;
}
export interface CreatedSigningKey extends SigningKey {
  private_key: string;
}
export interface Webhook {
  id: string;
  address: string;
  enabled: boolean;
  created_at: string;
}
export interface CreatedWebhook extends Webhook {
  signing_secret: string;
}
export interface Identity {
  access_token_name: string;
  permissions: string[];
  environment_id: string;
  environment_name: string;
  environment_type: "production" | "development";
  organization_id: string;
  organization_name: string;
}
export interface ReferrerRestriction {
  allowed_domains: string[];
  allow_no_referrer?: boolean;
}
export interface UserAgentRestriction {
  allow_no_user_agent: boolean;
  allow_high_risk_user_agent: boolean;
}
export interface PlaybackRestriction {
  id: string;
  created_at: string;
  updated_at: string;
  referrer: Required<ReferrerRestriction>;
  user_agent: UserAgentRestriction;
}
export type CreatePlaybackRestriction =
  | {
      referrer: ReferrerRestriction;
      user_agent?: Partial<UserAgentRestriction>;
    }
  | {
      referrer?: ReferrerRestriction;
      user_agent: Partial<UserAgentRestriction>;
    };
