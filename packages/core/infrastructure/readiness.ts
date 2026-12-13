import type { Pool, PoolClient } from "pg";

/** One bounded, shared read-only check per API instance; never queue probe storms. */
export function createReadinessProbe({
  database,
  headBucket,
  timeoutMs = 2500,
  cacheMs = 1000,
}: {
  database: Pick<Pool, "connect">;
  headBucket: (signal: AbortSignal) => Promise<unknown>;
  timeoutMs?: number;
  cacheMs?: number;
}) {
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 5000 ||
    !Number.isSafeInteger(cacheMs) ||
    cacheMs < 0 ||
    cacheMs > 1000
  )
    throw Error("Invalid readiness bounds.");
  let stopped = false;
  let cached: { ready: boolean; at: number } | undefined;
  let active: { result: Promise<boolean>; cancel: () => void } | undefined;
  const check = (): Promise<boolean> => {
    if (stopped) return Promise.resolve(false);
    if (active) return active.result;
    if (cached && Date.now() >= cached.at && Date.now() - cached.at < cacheMs)
      return Promise.resolve(cached.ready);
    const controller = new AbortController();
    let client: PoolClient | undefined,
      released = false,
      settled = false;
    let resolve!: (ready: boolean) => void;
    const result = new Promise<boolean>((done) => {
      resolve = done;
    });
    const release = (destroy = false) => {
      if (!client || released) return;
      released = true;
      client.removeListener("error", onClientError);
      client.release(destroy || undefined);
    };
    let timer: ReturnType<typeof setTimeout>;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cached = { ready, at: Date.now() };
      resolve(ready);
    };
    const cancel = () => {
      controller.abort();
      release(true);
      finish(false);
    };
    const onClientError = () => cancel();
    const observation = { result, cancel };
    active = observation;
    timer = setTimeout(cancel, timeoutMs);
    timer.unref();
    void (async () => {
      try {
        const acquired = await database.connect();
        if (controller.signal.aborted) {
          acquired.release(true);
          return;
        }
        client = acquired;
        client.once("error", onClientError);
        await client.query("SELECT 1");
        release();
        controller.signal.throwIfAborted();
        await headBucket(controller.signal);
        if (!controller.signal.aborted) finish(true);
      } catch {
        release(true);
        finish(false);
      } finally {
        clearTimeout(timer);
        release();
        // Keep an unresolved acquisition/driver/transport in flight after its
        // response deadline. Repeated requests reuse false until it settles.
        if (active === observation) active = undefined;
      }
    })();
    return result;
  };
  return {
    check,
    close: () => {
      stopped = true;
      active?.cancel();
    },
  };
}
