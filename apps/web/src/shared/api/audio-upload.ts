import { api } from "./asset-client";
import { sessionHeaders } from "./dashboard-client";
export type TrackUploadSession = {
  assetId: string;
  trackId: string;
  uploadId: string;
  key: string;
  s3UploadId: string;
  sizeBytes: number;
  partSize: number;
  expiresAt: string;
  status: string;
  filename: string;
  fingerprint: string;
};
export async function fileFingerprint(file: File) {
  const n = 64 * 1024,
    sample = new Blob([
      file.slice(0, n),
      file.slice(Math.max(0, file.size - n)),
      `${file.size}:${file.lastModified}`,
    ]);
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", await sample.arrayBuffer()),
    ),
    (v) => v.toString(16).padStart(2, "0"),
  ).join("");
}
export async function signTrackPart(
  apiKey: string,
  id: string,
  request: {
    method: string;
    key: string;
    uploadId?: string;
    partNumber?: number;
  },
  active: () => boolean,
) {
  if (!active()) throw new Error("Upload paused.");
  const result = await api<{
    url: string;
    key?: string;
    headers?: Record<string, string>;
  }>(apiKey, `/v1/uploads/${id}/sign`, {
    method: "POST",
    body: JSON.stringify(request),
  });
  if (!active()) throw new Error("Upload paused.");
  // The multipart-create shim is an authenticated API request, not an S3 request.
  if (
    request.method === "POST" &&
    !request.uploadId &&
    apiKey.startsWith("session:")
  )
    return {
      ...result,
      url: `/v1/uploads/${id}/s3-create`,
      headers: sessionHeaders(apiKey.slice(8)),
    };
  return result;
}

export type AudioUploadSession = TrackUploadSession;
export const signAudioPart = signTrackPart;
export type PendingTrackUpload = {
  id: string;
  status: string;
  filename: string;
  fingerprint: string;
  sizeBytes: number;
  expiresAt: string;
};
