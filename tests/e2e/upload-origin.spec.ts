import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

for (const origin of ["http://localhost:5178", "http://127.0.0.1:5178"]) {
  test(`direct upload CORS from ${origin}`, async ({ page, request }) => {
    const workspace = JSON.parse(
      await readFile(".local/current-workspace.json", "utf8"),
    );
    const key = (await readFile(workspace.keyFile, "utf8")).trim();
    const headers = { Authorization: `Bearer ${key}` };
    const response = await request.post("http://127.0.0.1:4321/v1/uploads", {
      headers: { ...headers, "Idempotency-Key": crypto.randomUUID() },
      data: {
        filename: "origin-test.mp4",
        title: "Origin test",
        contentType: "video/mp4",
        sizeBytes: 12,
      },
    });
    expect(response.status()).toBe(201);
    const session = await response.json();
    try {
      const signed = await request.post(
        `http://127.0.0.1:4321/v1/uploads/${session.uploadId}/sign`,
        {
          headers,
          data: {
            method: "PUT",
            key: session.key,
            uploadId: session.s3UploadId,
            partNumber: 1,
          },
        },
      );
      expect(signed.status()).toBe(200);
      await page.goto(origin);
      const result = await page.evaluate(
        async (url) => {
          try {
            const uploaded = await fetch(url, {
              method: "PUT",
              body: new Uint8Array(12),
              headers: { "Content-Type": "video/mp4" },
            });
            return {
              status: uploaded.status,
              etag: uploaded.headers.get("etag"),
            };
          } catch (error) {
            return { error: String(error) };
          }
        },
        (await signed.json()).url,
      );
      expect(result).toMatchObject({ status: 200 });
      expect(result.etag).toBeTruthy();
    } finally {
      await request.delete(
        `http://127.0.0.1:4321/v1/assets/${session.assetId}`,
        { headers },
      );
    }
  });
}
