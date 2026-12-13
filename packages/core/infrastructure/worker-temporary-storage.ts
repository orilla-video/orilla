import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { BigIntStatsFs } from "node:fs";
import type { WorkerService } from "./worker-health.js";

export type TemporaryStorageObserver = () => Promise<BigIntStatsFs | null>;
export type TemporaryStorageFloors = {
  minimumBytes: number;
  minimumInodes: number;
};

/** Observe only the filesystem backing this process's actual temporary directory. */
export function createTemporaryStorageObserver(): TemporaryStorageObserver {
  const directory = tmpdir();
  let inflight: { result: Promise<BigIntStatsFs | null> } | undefined;
  return async () => {
    // statfs has no cancellation primitive. Keep one request until it settles,
    // including after timeout, rather than filling the filesystem thread pool.
    if (!inflight) {
      const deadline = performance.now() + 1000;
      const native = statfs(directory, { bigint: true }).catch(() => null);
      const request = {
        result: new Promise<BigIntStatsFs | null>((resolve) => {
          const timer = setTimeout(() => resolve(null), 1000);
          timer.unref();
          void native.then((stats) => {
            clearTimeout(timer);
            if (inflight === request) inflight = undefined;
            // A caller joining after timeout must not reuse a late result.
            // Keep the native request owned until it settles, then retry fresh.
            resolve(performance.now() < deadline ? stats : null);
          });
        }),
      };
      inflight = request;
    }
    const stats = await inflight.result;
    const valid =
      stats !== null &&
      stats.bsize > 0n &&
      stats.blocks > 0n &&
      stats.bfree >= 0n &&
      stats.bfree <= stats.blocks &&
      stats.bavail <= stats.bfree &&
      stats.files >= 0n &&
      stats.ffree >= 0n &&
      stats.ffree <= stats.files;
    return valid ? stats : null;
  };
}

function validateFloors(floors: TemporaryStorageFloors) {
  if (
    [floors.minimumBytes, floors.minimumInodes].some(
      (n) => !Number.isSafeInteger(n) || n < 0,
    )
  )
    throw Error("Invalid temporary storage admission floor.");
}

export function temporaryStorageAllows(
  stats: BigIntStatsFs | null,
  floors: TemporaryStorageFloors,
) {
  validateFloors(floors);
  if (floors.minimumBytes === 0 && floors.minimumInodes === 0) return true;
  if (!stats) return false;
  const available = (stats.bavail < 0n ? 0n : stats.bavail) * stats.bsize;
  return (
    available >= BigInt(floors.minimumBytes) &&
    (floors.minimumInodes === 0 ||
      (stats.files > 0n && stats.ffree >= BigInt(floors.minimumInodes)))
  );
}

export function createTemporaryStorageAdmission(
  floors: TemporaryStorageFloors,
  observe: TemporaryStorageObserver = createTemporaryStorageObserver(),
) {
  validateFloors(floors);
  return async () => {
    if (floors.minimumBytes === 0 && floors.minimumInodes === 0) return true;
    return temporaryStorageAllows(await observe(), floors);
  };
}

export function createTemporaryStorageMetrics(
  service: WorkerService,
  {
    observe = createTemporaryStorageObserver(),
    floors = { minimumBytes: 0, minimumInodes: 0 },
  }: {
    observe?: TemporaryStorageObserver;
    floors?: TemporaryStorageFloors;
  } = {},
) {
  if (service !== "video" && service !== "webhooks")
    throw Error("Invalid worker metrics service.");
  validateFloors(floors);
  return async () => {
    const stats = await observe();
    const valid = stats !== null;
    let text =
      "# HELP orilla_worker_temporary_storage_collection_success Whether the temporary filesystem observation succeeded.\n# TYPE orilla_worker_temporary_storage_collection_success gauge\n" +
      `orilla_worker_temporary_storage_collection_success{service="${service}"} ${Number(valid)}\n`;
    if (service === "video") {
      text +=
        "# HELP orilla_worker_media_admission_enabled Whether temporary storage floors guard new heavy media claims.\n# TYPE orilla_worker_media_admission_enabled gauge\n" +
        `orilla_worker_media_admission_enabled{service="video"} ${Number(floors.minimumBytes > 0 || floors.minimumInodes > 0)}\n` +
        "# HELP orilla_worker_media_admission_allowed Whether the current temporary storage observation permits new heavy media claims.\n# TYPE orilla_worker_media_admission_allowed gauge\n" +
        `orilla_worker_media_admission_allowed{service="video"} ${Number(temporaryStorageAllows(stats, floors))}\n`;
    }
    if (!valid || !stats) return text;
    text +=
      "# HELP orilla_worker_temporary_storage_bytes Filesystem capacity, free bytes and bytes available to this worker; not per-tenant usage.\n# TYPE orilla_worker_temporary_storage_bytes gauge\n";
    for (const [kind, value] of [
      ["capacity", stats.blocks * stats.bsize],
      ["free", stats.bfree * stats.bsize],
      ["available", (stats.bavail < 0n ? 0n : stats.bavail) * stats.bsize],
    ] as const)
      text += `orilla_worker_temporary_storage_bytes{service="${service}",kind="${kind}"} ${value}\n`;
    // Zero total inodes means this filesystem does not expose a finite count.
    if (stats.files > 0n) {
      text +=
        "# HELP orilla_worker_temporary_storage_inodes Filesystem inode capacity and free inodes, omitted when unsupported.\n# TYPE orilla_worker_temporary_storage_inodes gauge\n";
      for (const [kind, value] of [
        ["capacity", stats.files],
        ["free", stats.ffree],
      ] as const)
        text += `orilla_worker_temporary_storage_inodes{service="${service}",kind="${kind}"} ${value}\n`;
    }
    return text;
  };
}
