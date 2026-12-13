import { apiError } from "../../shared/auth.js";
type Waiting = {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
/** Per-process admission for legacy source downloads and probes, including their temp cleanup. */
export class InputInspectionLimit {
  private active = 0;
  private waiting: Waiting[] = [];
  constructor(
    private readonly concurrency = 2,
    private readonly maxQueued = 8,
    private readonly waitMs = 30000,
  ) {}
  async run<T>(work: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await work();
    } finally {
      release();
    }
  }
  private busy() {
    return apiError(
      429,
      "rate_limited",
      "Source inspection is busy. Retry later.",
    );
  }
  private acquire(): Promise<() => void> {
    if (this.active < this.concurrency) {
      this.active++;
      return Promise.resolve(this.release());
    }
    if (this.waiting.length >= this.maxQueued)
      return Promise.reject(this.busy());
    return new Promise((resolve, reject) => {
      const entry: Waiting = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiting.indexOf(entry);
          if (index < 0) return;
          this.waiting.splice(index, 1);
          reject(this.busy());
        }, this.waitMs),
      };
      entry.timer.unref();
      this.waiting.push(entry);
    });
  }
  private release() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(this.release());
      } else this.active--;
    };
  }
}
