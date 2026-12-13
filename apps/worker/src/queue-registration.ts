import {
  processLegacyMP4,
  processLegacyMP4Cleanup,
  legacyMP4Controllers,
  type LegacyMP4Job,
} from "./jobs/legacy-mp4.js";
import {
  processMaster,
  processMasterCleanup,
  masterControllers,
  type MasterJob,
} from "./jobs/master.js";
import { processImage, imageControllers } from "./jobs/images.js";
import {
  processTrack,
  processTrackCleanup,
  trackControllers,
  type TrackJob,
} from "./jobs/tracks.js";
import {
  processRendition,
  processRenditionCleanup,
  renditionControllers,
  type RenditionJob,
} from "./jobs/renditions.js";
import { boss } from "../../../packages/core/infrastructure/queue.js";
import {
  DATA_VIEW_EXPORT_QUEUE,
  type DataViewExportJob,
} from "../../../packages/core/data-view-exports.js";
import {
  renderDataViewExport,
  dataViewExportControllers,
} from "./jobs/data-exports.js";
import { USAGE_STORAGE_QUEUE } from "../../../packages/core/usage/usage-storage.js";
import {
  processUsageScan,
  usageScanControllers,
  type UsageScanJob,
} from "./jobs/usage.js";
import { processEncoding, encodingControllers } from "./jobs/encoding.js";
import { processCleanup } from "./jobs/cleanup.js";
import type { AssetJob } from "./jobs/asset-job.js";
import { config } from "../../../packages/core/infrastructure/config.js";
import { startMediaPool, type MediaQueue } from "./media-pool.js";
import {
  createTemporaryStorageAdmission,
  type TemporaryStorageObserver,
} from "../../../packages/core/infrastructure/worker-temporary-storage.js";
import { videoWorkerQueues } from "../../../packages/core/infrastructure/queue-names.js";
export { videoWorkerQueues } from "../../../packages/core/infrastructure/queue-names.js";

/** Registration and lifecycle share each handler's active cancellation set. */
export const jobControllerSets = [
  encodingControllers,
  legacyMP4Controllers,
  masterControllers,
  imageControllers,
  renditionControllers,
  trackControllers,
  dataViewExportControllers,
  usageScanControllers,
];

export const mediaWorkerQueues: readonly MediaQueue[] = [
  { name: "encode", weight: 2, run: processEncoding },
  { name: "track-ingest", run: processTrack },
  { name: "image-render", run: processImage },
  { name: "legacy-mp4-render", run: processLegacyMP4 },
  { name: "static-render", run: processRendition },
  { name: "master-render", run: processMaster },
];
export const backgroundWorkerQueues = videoWorkerQueues.filter(
  (name) => !mediaWorkerQueues.some((queue) => queue.name === name),
);

export async function registerWorkerJobs({
  observeTemporaryStorage,
}: { observeTemporaryStorage?: TemporaryStorageObserver } = {}) {
  await boss.work<UsageScanJob>(
    USAGE_STORAGE_QUEUE,
    { batchSize: 1, localConcurrency: 4 },
    async (jobs) => {
      for (const job of jobs) await processUsageScan(job.data);
    },
  );
  await boss.work<DataViewExportJob>(
    DATA_VIEW_EXPORT_QUEUE,
    { batchSize: 1, localConcurrency: 1 },
    async (jobs) => {
      for (const job of jobs) await renderDataViewExport(job.data);
    },
  );
  await boss.work<LegacyMP4Job, void, { includeMetadata: true; batchSize: 1 }>(
    "legacy-mp4-cleanup",
    { includeMetadata: true, batchSize: 1 },
    async (jobs) => {
      for (const job of jobs) await processLegacyMP4Cleanup(job);
    },
  );
  await boss.work<AssetJob, void, { includeMetadata: true; batchSize: 1 }>(
    "cleanup",
    { includeMetadata: true, batchSize: 1 },
    async (jobs) => {
      for (const job of jobs) await processCleanup(job);
    },
  );
  await boss.work<MasterJob, void, { includeMetadata: true; batchSize: 1 }>(
    "master-cleanup",
    { includeMetadata: true, batchSize: 1 },
    async (jobs) => {
      for (const job of jobs) await processMasterCleanup(job);
    },
  );
  await boss.work<RenditionJob, void, { includeMetadata: true; batchSize: 1 }>(
    "static-cleanup",
    { includeMetadata: true, batchSize: 1 },
    async (jobs) => {
      for (const job of jobs) await processRenditionCleanup(job);
    },
  );
  await boss.work<TrackJob, void, { includeMetadata: true; batchSize: 1 }>(
    "track-cleanup",
    { includeMetadata: true, batchSize: 1 },
    async (jobs) => {
      for (const job of jobs) await processTrackCleanup(job);
    },
  );
  return startMediaPool(boss, mediaWorkerQueues, {
    concurrency: config.workerMediaConcurrency,
    admit: createTemporaryStorageAdmission(
      {
        minimumBytes: config.workerMinimumTemporaryBytes,
        minimumInodes: config.workerMinimumTemporaryInodes,
      },
      observeTemporaryStorage,
    ),
    onError: () => console.error("Media pool broker operation failed"),
  });
}
