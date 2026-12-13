export const USAGE_STORAGE_QUEUE = "usage-storage-scan";
export const DATA_VIEW_EXPORT_QUEUE = "data-view-export";

/** Shared inventory; registration remains owned by the video worker. */
export const videoWorkerQueues = [
  USAGE_STORAGE_QUEUE,
  DATA_VIEW_EXPORT_QUEUE,
  "legacy-mp4-render",
  "legacy-mp4-cleanup",
  "encode",
  "cleanup",
  "master-render",
  "master-cleanup",
  "static-render",
  "static-cleanup",
  "track-ingest",
  "track-cleanup",
  "image-render",
] as const;
