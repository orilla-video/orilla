import type { RequestOptions } from "./types.js";
import { createAudioFileTransfers } from "./audio-file-upload.js";
export type {
  AudioTrackFileMetadata,
  AudioTrackFileUploadOptions,
  AudioTrackFileResumeOptions,
} from "./audio-file-upload.js";
import { createTextFileTransfers } from "./track-file-upload.js";
export type {
  TextTrackFileMetadata,
  TextTrackFileUploadOptions,
  TextTrackFileResumeOptions,
} from "./track-file-upload.js";
export interface TrackUploadComplete {
  assetId: string;
  trackId: string;
  status: "completed";
}
export interface TrackUploadCreateOptions extends RequestOptions {
  idempotencyKey: string;
}
export type CreateTextTrackUpload = {
  filename: string;
  sizeBytes: number;
  contentType: string;
  fingerprint: string;
  language_code: string;
  name?: string;
  passthrough?: string;
} & (
  | { text_type: "subtitles"; closed_captions?: boolean }
  | { text_type: "chapters"; closed_captions?: never }
);
export interface CreateAudioTrackUpload {
  filename: string;
  sizeBytes: number;
  contentType: string;
  fingerprint: string;
  language_code: string;
  name?: string;
}
export interface TrackUploadSession {
  trackType?: "audio" | "text";
  assetId: string;
  trackId: string;
  uploadId: string;
  key: string;
  s3UploadId: string | null;
  filename: string;
  fingerprint: string;
  sizeBytes: number;
  partSize: number;
  expiresAt: string;
  status: "creating" | "uploading" | "completed" | "cancelled" | "expired";
}
export interface TrackUploadSignRequest {
  method: "POST" | "PUT" | "GET" | "DELETE";
  key: string;
  uploadId?: string;
  partNumber?: number;
}
export interface TrackUploadSignature {
  url: string;
  key: string;
  headers?: Record<string, string>;
}
type Request = <T>(
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions,
) => Promise<T>;
/** Owned extension: S3 multipart management for attached tracks, not primary video uploads. */
export function createTrackUploadResources(
  request: Request,
  id: (value: string) => string,
  getFetch: () => typeof fetch = () => globalThis.fetch,
) {
  const path = (uploadId: string) => "video/v1/track-uploads/" + id(uploadId);
  const resources = {
    createAudio: (
      assetId: string,
      body: CreateAudioTrackUpload,
      options: TrackUploadCreateOptions,
    ) =>
      request<TrackUploadSession>(
        "POST",
        `video/v1/assets/${id(assetId)}/audio-uploads`,
        body,
        options,
      ),
    createText: (
      assetId: string,
      body: CreateTextTrackUpload,
      options: TrackUploadCreateOptions,
    ) =>
      request<TrackUploadSession>(
        "POST",
        `video/v1/assets/${id(assetId)}/text-uploads`,
        body,
        options,
      ),
    retrieve: (uploadId: string, options?: RequestOptions) =>
      request<TrackUploadSession>("GET", path(uploadId), undefined, options),
    prepare: (uploadId: string, options?: RequestOptions) =>
      request<TrackUploadSession>(
        "POST",
        path(uploadId) + "/prepare",
        undefined,
        options,
      ),
    sign: (
      uploadId: string,
      body: TrackUploadSignRequest,
      options?: RequestOptions,
    ) =>
      request<TrackUploadSignature>(
        "POST",
        path(uploadId) + "/sign",
        body,
        options,
      ),
    complete: (uploadId: string, options?: RequestOptions) =>
      request<TrackUploadComplete>(
        "POST",
        path(uploadId) + "/complete",
        undefined,
        options,
      ),
    cancel: (uploadId: string, options?: RequestOptions) =>
      request<{ status: "deleting" }>(
        "DELETE",
        path(uploadId),
        undefined,
        options,
      ),
  };
  return {
    ...resources,
    ...createTextFileTransfers(resources, getFetch),
    ...createAudioFileTransfers(resources, getFetch),
  };
}
