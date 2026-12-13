import type {
  AssetStatus,
  AssetProcessing,
} from "../../../../../packages/contracts/library";

const statusLabels: Record<AssetStatus, string> = {
  uploading: "Uploading",
  processing: "Processing",
  ready: "Ready",
  errored: "Error",
  deleting: "Deleting",
  deleted: "Deleted",
};

const processingLabels = {
  queued: "Queued",
  running: "Processing",
  recovering: "Recovering",
};
export const processingMessages = {
  queued: "Waiting for a worker",
  running: "Preparing video versions",
  recovering: "Waiting for processing to resume",
};

export function Status({
  status,
  processing,
}: {
  status: AssetStatus;
  processing?: AssetProcessing | null;
}) {
  return (
    <span className={`status status-${status}`}>
      <span />
      {(status === "processing" && processing
        ? processingLabels[processing.phase]
        : null) ||
        statusLabels[status] ||
        status}
    </span>
  );
}
