import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { PutObjectCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { s3 } from "../packages/core/infrastructure/storage.js";
import { config } from "../packages/core/infrastructure/config.js";

const root = "usage-storage-fixture/" + randomUUID();
const files = [
  ["a/one", 3],
  ["a/nested/two", 5],
  ["b/three", 7],
  ["loose.bin", 11],
] as const;
beforeAll(async () => {
  for (const [name, size] of files)
    await s3.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: root + "/" + name,
        Body: Buffer.alloc(size, 7),
      }),
    );
});
afterAll(async () => {
  await s3.send(
    new DeleteObjectsCommand({
      Bucket: config.bucket,
      Delete: { Objects: files.map(([name]) => ({ Key: root + "/" + name })) },
    }),
  );
});

it("counts real paged S3 objects once across overlapping prefixes and an external original key", async () => {
  const { scanUsageStorage } = await import(
    "../packages/core/usage/usage-storage.js"
  );
  const result = await scanUsageStorage(
    [root + "/a/", root + "/a/nested/", root + "/b/"],
    [root + "/a/one", root + "/loose.bin"],
    { pageSize: 1 },
  );
  expect(result).toMatchObject({
    status: "complete",
    bytes: "26",
    observedBytes: "26",
    objectCount: 4,
    pages: 3,
    error: null,
  });
});
it("reports a genuinely empty prefix as measured zero", async () => {
  const { scanUsageStorage } = await import(
    "../packages/core/usage/usage-storage.js"
  );
  expect(await scanUsageStorage([root + "/empty/"], [])).toMatchObject({
    status: "complete",
    bytes: "0",
    objectCount: 0,
    error: null,
  });
});
it("keeps a page-budget-limited scan partial instead of presenting it as total storage", async () => {
  const { scanUsageStorage } = await import(
    "../packages/core/usage/usage-storage.js"
  );
  expect(
    await scanUsageStorage([root + "/a/"], [], { pageSize: 1, maxPages: 1 }),
  ).toMatchObject({
    status: "partial",
    bytes: null,
    observedBytes: "5",
    objectCount: 1,
    error: "scan_limit",
  });
});
it("keeps an actual missing-bucket response unknown instead of measured zero", async () => {
  const { scanUsageStorage } = await import(
    "../packages/core/usage/usage-storage.js"
  );
  expect(
    await scanUsageStorage([root + "/a/"], [], {
      bucket: "absent-usage-fixture-" + randomUUID(),
    }),
  ).toMatchObject({
    status: "error",
    bytes: null,
    error: "storage_unavailable",
  });
});
