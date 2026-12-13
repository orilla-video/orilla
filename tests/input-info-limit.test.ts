import { it, expect, vi } from "vitest";
import { InputInspectionLimit } from "../apps/api/src/modules/compatibility/input-limit.js";
it("an expired queued inspection never starts and leaves room for a later request", async () => {
  vi.useFakeTimers();
  const limit = new InputInspectionLimit(1, 1, 30000),
    started: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const active = limit.run(async () => {
    started.push("active");
    await gate;
    return "active";
  });
  let later: Promise<string> | undefined;
  try {
    await Promise.resolve();
    const expired = limit.run(async () => {
      started.push("expired");
      return "expired";
    });
    const rejection = expect(expired).rejects.toMatchObject({
      statusCode: 429,
    });
    await vi.advanceTimersByTimeAsync(30000);
    await rejection;
    expect(started).toEqual(["active"]);
    later = limit.run(async () => {
      started.push("later");
      return "later";
    });
    release();
    expect(await later).toBe("later");
    expect(started).toEqual(["active", "later"]);
  } finally {
    release();
    await Promise.allSettled([active, ...(later ? [later] : [])]);
    vi.useRealTimers();
  }
});
it("a failed admitted inspection releases its slot to the next waiting source", async () => {
  const limit = new InputInspectionLimit(1, 1, 30000);
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const failed = limit.run(async () => {
    await gate;
    throw new Error("Probe failed");
  });
  const failure = expect(failed).rejects.toThrow("Probe failed");
  const next = limit.run(async () => "next source");
  release();
  await failure;
  expect(await next).toBe("next source");
});
