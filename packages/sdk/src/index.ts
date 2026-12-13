import { APITransport, type OrillaOptions } from "./http.js";
export { OrillaAPIError, type OrillaOptions } from "./http.js";
import { createTrackUploadResources } from "./track-uploads.js";
export type * from "./track-uploads.js";
import type {
  Page,
  List,
  RequestOptions,
  Asset,
  CreateAsset,
  UpdateAsset,
  CreateUpload,
  Upload,
  PlaybackID,
  Policy,
  MP4Support,
  StaticRequest,
  StaticRendition,
  TextInput,
  AudioInput,
  Track,
  InputInfo,
  SigningKey,
  CreatedSigningKey,
  Webhook,
  CreatedWebhook,
  Identity,
  PlaybackRestriction,
  CreatePlaybackRestriction,
  ReferrerRestriction,
  UserAgentRestriction,
} from "./types.js";
import { verifyWebhookSignature, unwrapWebhook } from "./webhooks.js";
import {
  modifierClaims,
  type PlaybackModifiers,
} from "./playback-modifiers.js";
import { createDataResources } from "./data.js";
import type { UsageQuery, UsageResponse, UsageExportQuery } from "./usage.js";
export type * from "./usage.js";
export type {
  EngagementQuery,
  EngagementHotspotQuery,
  EngagementIdentity,
  EngagementHotspot,
  EngagementMeta,
  EngagementHeatmapResponse,
  EngagementHotspotsResponse,
} from "./data-engagement.js";
export type {
  SubviewType,
  SubviewRenditionDimension,
  SubviewViewDimension,
  SubviewDimension,
  SubviewWindow,
  SubviewBreakdownQuery,
  SubviewComparisonQuery,
  SubviewTimeseriesQuery,
  SubviewDimensionValuesQuery,
  SubviewMeta,
  SubviewCoverage,
  SubviewEnvelope,
  SubviewBreakdownRow,
  SubviewDimensionValue,
  SubviewComparisonGroup,
  SubviewTimeseriesBucket,
  SubviewTimeseriesResponse,
  SubviewDimensionsResponse,
  SubviewPage,
  SubviewPagePromise,
} from "./data-subviews.js";
export type * from "./data.js";
export type * from "./data-alerts.js";
export type * from "./data-annotations.js";
export type {
  PlaybackModifiers,
  PlaybackResolution,
  InstantClip,
} from "./playback-modifiers.js";
export type * from "./types.js";
export { uploadFile, type UploadOptions } from "./upload.js";
export { signPlaybackToken, type TokenOptions } from "./jwt.js";
export {
  verifyWebhookSignature,
  unwrapWebhook,
  WebhookVerificationError,
  type WebhookVerificationOptions,
  type WebhookVerificationCode,
  type WebhookEvent,
} from "./webhooks.js";

const id = (value: string) => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value))
    throw new TypeError("Invalid resource ID.");
  return encodeURIComponent(value);
};
export class Orilla {
  readonly #transport: APITransport;

  constructor(options: OrillaOptions) {
    this.#transport = new APITransport(options);
  }
  readonly trackUploads = createTrackUploadResources(
    <T>(
      method: string,
      path: string,
      body?: unknown,
      options?: RequestOptions,
    ) => this.#transport.request<T>(method, path, body, options),
    id,
    () => this.#transport.fetch,
  );
  readonly data = createDataResources(
    <T>(
      method: string,
      path: string,
      body: unknown,
      o?: RequestOptions,
      q?: object,
      envelope?: boolean,
    ) => this.#transport.request<T>(method, path, body, o, q, envelope),
  );
  readonly usage = {
    exportCSV: (query: UsageExportQuery = {}, options?: RequestOptions) =>
      this.#transport.request<string>(
        "GET",
        "/video/v1/usage/export.csv",
        undefined,
        options,
        {
          asset_id: query.assetId,
          "timeframe[]": query.timeframe,
          schema: query.schema,
        },
        false,
        "csv",
      ),
    retrieve: (query: UsageQuery = {}, options?: RequestOptions) =>
      this.#transport.request<UsageResponse>(
        "GET",
        "/video/v1/usage",
        undefined,
        options,
        {
          page: query.page,
          limit: query.limit,
          asset_id: query.assetId,
          "timeframe[]": query.timeframe,
        },
        true,
      ),
  };
  readonly playbackRestrictions = {
    create: (body: CreatePlaybackRestriction, o?: RequestOptions) =>
      this.#transport.request<PlaybackRestriction>(
        "POST",
        "video/v1/playback-restrictions",
        body,
        o,
      ),
    list: (page?: Page, o?: RequestOptions) =>
      this.#transport.request<List<PlaybackRestriction>>(
        "GET",
        "video/v1/playback-restrictions",
        undefined,
        o,
        page,
        true,
      ),
    retrieve: (restrictionId: string, o?: RequestOptions) =>
      this.#transport.request<PlaybackRestriction>(
        "GET",
        `video/v1/playback-restrictions/${id(restrictionId)}`,
        undefined,
        o,
      ),
    delete: (restrictionId: string, o?: RequestOptions) =>
      this.#transport.request<void>(
        "DELETE",
        `video/v1/playback-restrictions/${id(restrictionId)}`,
        undefined,
        o,
      ),
    updateReferrer: (
      restrictionId: string,
      body: ReferrerRestriction,
      o?: RequestOptions,
    ) =>
      this.#transport.request<PlaybackRestriction>(
        "PUT",
        `video/v1/playback-restrictions/${id(restrictionId)}/referrer`,
        body,
        o,
      ),
    updateUserAgent: (
      restrictionId: string,
      body: UserAgentRestriction,
      o?: RequestOptions,
    ) =>
      this.#transport.request<PlaybackRestriction>(
        "PUT",
        `video/v1/playback-restrictions/${id(restrictionId)}/user_agent`,
        body,
        o,
      ),
  };
  readonly assets = {
    setMP4Support: (assetId: string, mode: MP4Support, o?: RequestOptions) =>
      this.#transport.request<Asset>(
        "PUT",
        `video/v1/assets/${id(assetId)}/mp4-support`,
        { mp4_support: mode },
        o,
      ),
    create: (body: CreateAsset, o?: RequestOptions) =>
      this.#transport.request<Asset>("POST", "video/v1/assets", body, o),
    list: (page?: Page, o?: RequestOptions) =>
      this.#transport.request<List<Asset>>(
        "GET",
        "video/v1/assets",
        undefined,
        o,
        page,
        true,
      ),
    retrieve: (assetId: string, o?: RequestOptions) =>
      this.#transport.request<Asset>(
        "GET",
        `video/v1/assets/${id(assetId)}`,
        undefined,
        o,
      ),
    update: (assetId: string, body: UpdateAsset, o?: RequestOptions) =>
      this.#transport.request<Asset>(
        "PATCH",
        `video/v1/assets/${id(assetId)}`,
        body,
        o,
      ),
    delete: (assetId: string, o?: RequestOptions) =>
      this.#transport.request<void>(
        "DELETE",
        `video/v1/assets/${id(assetId)}`,
        undefined,
        o,
      ),
    inputInfo: (assetId: string, o?: RequestOptions) =>
      this.#transport.request<InputInfo[]>(
        "GET",
        `video/v1/assets/${id(assetId)}/input-info`,
        undefined,
        o,
      ),
    resetThumbnail: (assetId: string, o?: RequestOptions) =>
      this.#transport.request<void>(
        "DELETE",
        `video/v1/assets/${id(assetId)}/thumbnail-time`,
        undefined,
        o,
      ),
    createPlaybackId: (assetId: string, policy: Policy, o?: RequestOptions) =>
      this.#transport.request<PlaybackID>(
        "POST",
        `video/v1/assets/${id(assetId)}/playback-ids`,
        { policy },
        o,
      ),
    retrievePlaybackId: (
      assetId: string,
      playbackId: string,
      o?: RequestOptions,
    ) =>
      this.#transport.request<PlaybackID>(
        "GET",
        `video/v1/assets/${id(assetId)}/playback-ids/${id(playbackId)}`,
        undefined,
        o,
      ),
    deletePlaybackId: (
      assetId: string,
      playbackId: string,
      o?: RequestOptions,
    ) =>
      this.#transport.request<void>(
        "DELETE",
        `video/v1/assets/${id(assetId)}/playback-ids/${id(playbackId)}`,
        undefined,
        o,
      ),
    setMasterAccess: (
      assetId: string,
      access: "none" | "temporary",
      o?: RequestOptions,
    ) =>
      this.#transport.request<Asset>(
        "PUT",
        `video/v1/assets/${id(assetId)}/master-access`,
        { master_access: access },
        o,
      ),
    createRendition: (
      assetId: string,
      body: StaticRequest,
      o?: RequestOptions,
    ) =>
      this.#transport.request<StaticRendition>(
        "POST",
        `video/v1/assets/${id(assetId)}/static-renditions`,
        body,
        o,
      ),
    deleteRendition: (
      assetId: string,
      renditionId: string,
      o?: RequestOptions,
    ) =>
      this.#transport.request<void>(
        "DELETE",
        `video/v1/assets/${id(assetId)}/static-renditions/${id(renditionId)}`,
        undefined,
        o,
      ),
    createTrack: (
      assetId: string,
      body: TextInput | AudioInput,
      o?: RequestOptions,
    ) =>
      this.#transport.request<Track>(
        "POST",
        `video/v1/assets/${id(assetId)}/tracks`,
        body,
        o,
      ),
    updateTrack: (
      assetId: string,
      trackId: string,
      body: Partial<
        Pick<
          TextInput,
          "language_code" | "name" | "closed_captions" | "passthrough"
        >
      >,
      o?: RequestOptions,
    ) =>
      this.#transport.request<Track>(
        "PATCH",
        `video/v1/assets/${id(assetId)}/tracks/${id(trackId)}`,
        body,
        o,
      ),
    deleteTrack: (assetId: string, trackId: string, o?: RequestOptions) =>
      this.#transport.request<void>(
        "DELETE",
        `video/v1/assets/${id(assetId)}/tracks/${id(trackId)}`,
        undefined,
        o,
      ),
  };
  readonly uploads = {
    create: (body: CreateUpload, o?: RequestOptions) =>
      this.#transport.request<Upload>("POST", "video/v1/uploads", body, o),
    list: (page?: Page, o?: RequestOptions) =>
      this.#transport.request<List<Upload>>(
        "GET",
        "video/v1/uploads",
        undefined,
        o,
        page,
        true,
      ),
    retrieve: (uploadId: string, o?: RequestOptions) =>
      this.#transport.request<Upload>(
        "GET",
        `video/v1/uploads/${id(uploadId)}`,
        undefined,
        o,
      ),
    cancel: (uploadId: string, o?: RequestOptions) =>
      this.#transport.request<Upload>(
        "PUT",
        `video/v1/uploads/${id(uploadId)}/cancel`,
        undefined,
        o,
      ),
  };
  readonly signingKeys = {
    create: (o?: RequestOptions) =>
      this.#transport.request<CreatedSigningKey>(
        "POST",
        "system/v1/signing-keys",
        undefined,
        o,
      ),
    list: (page?: Page, o?: RequestOptions) =>
      this.#transport.request<List<SigningKey>>(
        "GET",
        "system/v1/signing-keys",
        undefined,
        o,
        page,
        true,
      ),
    retrieve: (keyId: string, o?: RequestOptions) =>
      this.#transport.request<SigningKey>(
        "GET",
        `system/v1/signing-keys/${id(keyId)}`,
        undefined,
        o,
      ),
    delete: (keyId: string, o?: RequestOptions) =>
      this.#transport.request<void>(
        "DELETE",
        `system/v1/signing-keys/${id(keyId)}`,
        undefined,
        o,
      ),
  };
  readonly webhooks = {
    verifySignature: verifyWebhookSignature,
    unwrap: unwrapWebhook,
    create: (address: string, o?: RequestOptions) =>
      this.#transport.request<CreatedWebhook>(
        "POST",
        "system/v1/webhooks",
        { address },
        o,
      ),
    list: (page?: Page, o?: RequestOptions) =>
      this.#transport.request<List<Webhook>>(
        "GET",
        "system/v1/webhooks",
        undefined,
        o,
        page,
        true,
      ),
    retrieve: (webhookId: string, o?: RequestOptions) =>
      this.#transport.request<Webhook>(
        "GET",
        `system/v1/webhooks/${id(webhookId)}`,
        undefined,
        o,
      ),
    update: (
      webhookId: string,
      body: { address?: string; enabled?: boolean },
      o?: RequestOptions,
    ) =>
      this.#transport.request<Webhook>(
        "PATCH",
        `system/v1/webhooks/${id(webhookId)}`,
        body,
        o,
      ),
    delete: (webhookId: string, o?: RequestOptions) =>
      this.#transport.request<void>(
        "DELETE",
        `system/v1/webhooks/${id(webhookId)}`,
        undefined,
        o,
      ),
  };
  whoami = (o?: RequestOptions) =>
    this.#transport.request<Identity>("GET", "system/v1/whoami", undefined, o);
  playbackId = (playbackId: string, o?: RequestOptions) =>
    this.#transport.request<
      PlaybackID & { object: { type: "asset"; id: string } }
    >("GET", `video/v1/playback-ids/${id(playbackId)}`, undefined, o);
  #media(
    path: string,
    token?: string,
    parameter = "token",
    modifiers?: PlaybackModifiers,
  ) {
    const url = new URL(path, this.#transport.baseURL);
    if (token && modifiers !== undefined)
      throw new TypeError("Signed playback modifiers belong in the token.");
    for (const [key, value] of Object.entries(modifierClaims(modifiers)))
      url.searchParams.set(
        key,
        String(value).replace(
          /^(\d)(?:\.(\d+))?e-(\d+)$/,
          (_, digit: string, fraction: string = "", exponent: string) =>
            "0." + "0".repeat(Number(exponent) - 1) + digit + fraction,
        ),
      );
    if (token) url.searchParams.set(parameter, token);
    return url.toString();
  }
  readonly media = {
    hlsURL: (
      playbackId: string,
      token?: string,
      modifiers?: PlaybackModifiers,
    ) =>
      this.#media(`stream/${id(playbackId)}.m3u8`, token, "token", modifiers),
    embedURL: (
      playbackId: string,
      token?: string,
      modifiers?: PlaybackModifiers,
    ) =>
      this.#media(
        `embed/${id(playbackId)}`,
        token,
        "playback-token",
        modifiers,
      ),
    thumbnailURL: (playbackId: string, token?: string) =>
      this.#media(`image/${id(playbackId)}/thumbnail.jpg`, token),
    storyboardURL: (
      playbackId: string,
      token?: string,
      clip?: import("./playback-modifiers.js").InstantClip,
    ) =>
      this.#media(
        `image/${id(playbackId)}/storyboard.json`,
        token,
        "token",
        clip,
      ),
    downloadURL: (playbackId: string, name: string, token?: string) => {
      if (
        !/^(highest|\d+p|capped-1080p|high|medium|low)\.mp4$|^audio\.m4a$/.test(
          name,
        )
      )
        throw new TypeError("Invalid rendition filename.");
      return this.#media(`stream/${id(playbackId)}/${name}`, token);
    },
  };
}
