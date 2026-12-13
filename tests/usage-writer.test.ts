import { it, expect } from "vitest";
import { config } from "../packages/core/infrastructure/config.js";

it("bounds an actual PostgreSQL write wait with a server statement deadline", async () => {
  const { createUsageWriter } = await import(
    "../packages/core/usage/usage-writer.js"
  );
  const writer = createUsageWriter(config.databaseUrl);
  try {
    await expect(
      writer.database.query("SELECT pg_sleep(2)"),
    ).rejects.toMatchObject({ code: "57014" });
    expect(
      (await writer.database.query("SELECT 17 AS value")).rows[0].value,
    ).toBe(17);
  } finally {
    expect(await writer.stop()).toBe(true);
  }
});

it("bounds queued writes, drains existing work and rejects new work after shutdown", async () => {
  const { createUsageWriter } = await import(
    "../packages/core/usage/usage-writer.js"
  );
  const writer = createUsageWriter(config.databaseUrl);
  const writes = Array.from({ length: 32 }, () =>
    writer.database.query("SELECT pg_sleep(2)"),
  );
  const outcomes = Promise.allSettled(writes);
  try {
    await expect(writer.database.query("SELECT 18")).rejects.toThrow(
      "usage_write_capacity",
    );
    const stopped = writer.stop();
    await expect(writer.database.query("SELECT 19")).rejects.toThrow(
      "usage_writer_closed",
    );
    expect(await stopped).toBe(true);
    expect(
      (await outcomes).every((result) => result.status === "rejected"),
    ).toBe(true);
    expect(await writer.stop()).toBe(true);
  } finally {
    await writer.stop();
    await outcomes;
  }
});
