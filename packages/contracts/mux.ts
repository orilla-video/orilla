// Supported subset of the public Mux API contracts.
// Unknown settings must fail explicitly, never silently imply media feature parity.
export const pagination = {
  type: "object",
  additionalProperties: false,
  properties: {
    page: { type: "integer", minimum: 1, maximum: 1000000, default: 1 },
    limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
  },
};
export const idParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", minLength: 1, maxLength: 128 } },
};
export const uploadParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", format: "uuid" } },
};
export const staticResolutions = [
  "highest",
  "audio-only",
  "2160p",
  "1440p",
  "1080p",
  "720p",
  "540p",
  "480p",
  "360p",
  "270p",
] as const;
export interface StaticRequest {
  resolution: (typeof staticResolutions)[number];
  passthrough?: string;
}
export const staticRequest = {
  type: "object",
  additionalProperties: false,
  required: ["resolution"],
  properties: {
    resolution: { type: "string", enum: [...staticResolutions] },
    passthrough: { type: "string", maxLength: 255 },
  },
};
export interface TextTrackRequest {
  url: string;
  type: "text";
  text_type: "subtitles" | "chapters";
  language_code: string;
  name?: string;
  closed_captions?: boolean;
  passthrough?: string;
}
export interface AudioTrackRequest {
  url: string;
  type: "audio";
  language_code: string;
  name?: string;
  passthrough?: string;
  text_type?: never;
  closed_captions?: never;
}
export type TrackRequest = TextTrackRequest | AudioTrackRequest;
export const trackMetadata = {
  type: "object",
  additionalProperties: false,
  properties: {
    language_code: { type: "string", minLength: 1, maxLength: 128 },
    name: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      pattern: '^[^"\\u0000-\\u001f\\u007f]+$',
    },
    closed_captions: { type: "boolean" },
    passthrough: { type: "string", maxLength: 255 },
  },
};
export const textTrackRequest = {
  ...trackMetadata,
  required: ["url", "type", "text_type", "language_code"],
  properties: {
    ...trackMetadata.properties,
    url: { type: "string", minLength: 1, maxLength: 8192 },
    type: { type: "string", enum: ["text"] },
    text_type: { type: "string", enum: ["subtitles", "chapters"] },
  },
};
export const audioTrackRequest = {
  type: "object",
  additionalProperties: false,
  required: ["url", "type", "language_code"],
  properties: {
    url: { type: "string", minLength: 1, maxLength: 8192 },
    type: { type: "string", enum: ["audio"] },
    language_code: trackMetadata.properties.language_code,
    name: trackMetadata.properties.name,
    passthrough: trackMetadata.properties.passthrough,
  },
};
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
export const overlayInput = {
  type: "object",
  additionalProperties: false,
  required: ["url", "overlay_settings"],
  properties: {
    url: { type: "string", minLength: 1, maxLength: 8192 },
    overlay_settings: {
      type: "object",
      additionalProperties: false,
      properties: {
        width: { type: "string", pattern: "^[0-9]+(\\.[0-9]+)?(%|px)$" },
        height: { type: "string", pattern: "^[0-9]+(\\.[0-9]+)?(%|px)$" },
        horizontal_align: { type: "string", enum: ["left", "center", "right"] },
        vertical_align: { type: "string", enum: ["top", "middle", "bottom"] },
        horizontal_margin: {
          type: "string",
          pattern: "^-?[0-9]+(\\.[0-9]+)?(%|px)$",
        },
        vertical_margin: {
          type: "string",
          pattern: "^-?[0-9]+(\\.[0-9]+)?(%|px)$",
        },
        opacity: { type: "string", pattern: "^[0-9]+(\\.[0-9]+)?%$" },
      },
    },
  },
};
export const overlayList = { type: "array", maxItems: 5, items: overlayInput };
export const assetSettings = {
  type: "object",
  additionalProperties: false,
  properties: {
    test: { type: "boolean" },
    mp4_support: {
      type: "string",
      enum: [
        "none",
        "standard",
        "capped-1080p",
        "audio-only",
        "audio-only,capped-1080p",
      ],
    },
    normalize_audio: { type: "boolean" },
    master_access: { type: "string", enum: ["none", "temporary"] },
    max_resolution_tier: { type: "string", enum: ["1080p", "1440p", "2160p"] },
    inputs: {
      type: "array",
      items: {
        oneOf: [
          overlayInput,
          textTrackRequest,
          {
            type: "object",
            additionalProperties: false,
            properties: {
              language_code: trackMetadata.properties.language_code,
              name: trackMetadata.properties.name,
            },
          },
        ],
      },
    },
    static_renditions: { type: "array", maxItems: 10, items: staticRequest },
    playback_policies: {
      anyOf: [
        { type: "string", enum: ["public", "signed"] },
        {
          type: "array",
          maxItems: 2,
          uniqueItems: true,
          items: { type: "string", enum: ["public", "signed"] },
        },
      ],
    },
    passthrough: { type: "string", maxLength: 255 },
    meta: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string", maxLength: 512 },
        creator_id: { type: "string", maxLength: 128 },
        external_id: { type: "string", maxLength: 128 },
      },
    },
  },
};
export interface AssetSettings {
  test?: boolean;
  mp4_support?:
    | "none"
    | "standard"
    | "capped-1080p"
    | "audio-only"
    | "audio-only,capped-1080p";
  normalize_audio?: boolean;
  master_access?: "none" | "temporary";
  max_resolution_tier?: "1080p" | "1440p" | "2160p";
  thumbnail_time?: number;
  inputs?: Array<
    TextTrackRequest | OverlayInput | { language_code?: string; name?: string }
  >;
  static_renditions?: StaticRequest[];
  playback_policies?: "public" | "signed" | Array<"public" | "signed">;
  passthrough?: string;
  meta?: { title?: string; creator_id?: string; external_id?: string };
}
export interface Page {
  page?: number;
  limit?: number;
}
export function paging(query: Page) {
  const limit = query.limit ?? 25,
    page = query.page ?? 1;
  return { limit, page, offset: (page - 1) * limit };
}
export const unixTime = (value: Date | string) =>
  String(Math.floor(new Date(value).getTime() / 1000));

export const metadataUpdate = {
  type: "object",
  additionalProperties: false,
  properties: {
    meta: assetSettings.properties.meta,
    passthrough: assetSettings.properties.passthrough,
    thumbnail_time: { type: "number", minimum: 0 },
  },
};
