import type { OverlayInput } from "./Watermarks";
import type { ResolutionTier } from "../../shared/ui/ResolutionSelect";

export type UploadSession = {
  overlays?: OverlayInput[];
  test?: boolean;
  test_expires_at?: string | null;
  normalize_audio?: boolean;
  max_resolution_tier?: ResolutionTier;
  assetId: string;
  uploadId: string;
  key: string;
  s3UploadId: string;
  sizeBytes: number;
  partSize: number;
  expiresAt: string;
  status?: string;
};
export type SavedUpload = UploadSession & {
  testMode?: boolean;
  normalizeAudio?: boolean;
  audioOnly?: boolean;
  maxResolutionTier?: ResolutionTier;
  filename: string;
  fingerprint: string;
  title: string;
};
const STORAGE_KEY = "orilla.pending-uploads.v1";

export function getSaved(): SavedUpload[] {
  try {
    const entries = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(entries)
      ? entries.filter(
          (e) =>
            typeof e?.uploadId === "string" &&
            typeof e?.filename === "string" &&
            typeof e?.fingerprint === "string" &&
            Date.parse(e.expiresAt) > Date.now(),
        )
      : [];
  } catch {
    return [];
  }
}
export function saveUploads(entries: SavedUpload[]) {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(
        entries.map(({ overlays: _privateImages, ...entry }) => entry),
      ),
    );
  } catch {
    /* Upload still works when local persistence is unavailable. */
  }
}
export async function fingerprint(file: File) {
  const sampleSize = 64 * 1024;
  const sample = new Blob([
    file.slice(0, sampleSize),
    file.slice(Math.max(0, file.size - sampleSize)),
    `${file.size}:${file.lastModified}`,
  ]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await sample.arrayBuffer(),
  );
  return [...new Uint8Array(digest)]
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
}
