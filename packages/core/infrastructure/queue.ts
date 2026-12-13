import { PgBoss } from "pg-boss";
import type { PoolClient } from "pg";
import { config } from "./config.js";
import { DATA_VIEW_EXPORT_QUEUE } from "../data-view-exports.js";
import { USAGE_STORAGE_QUEUE } from "../usage/usage-storage.js";
export const boss = new PgBoss({ connectionString: config.databaseUrl });
/** Keep a broker operation and its application outbox receipt in one transaction. */
export const queueDatabase = (db: Pick<PoolClient, "query">) => ({
  executeSql: (text: string, values?: unknown[]) => db.query(text, values),
});
export async function startQueue() {
  boss.on("error", () => console.error("Queue operation failed"));
  await boss.start();
  await boss.createQueue(USAGE_STORAGE_QUEUE, {
    retryLimit: 0,
    expireInSeconds: 120,
  });
  await boss.createQueue(DATA_VIEW_EXPORT_QUEUE, {
    retryLimit: 0,
    expireInSeconds: 360,
  });
  await boss.createQueue("legacy-mp4-render", {
    retryLimit: 2,
    retryDelay: 10,
    expireInSeconds: 14400,
  });
  await boss.createQueue("legacy-mp4-cleanup", {
    retryLimit: 60,
    retryDelay: 10,
    retryBackoff: true,
  });
  await boss.createQueue("master-render", {
    retryLimit: 2,
    retryDelay: 10,
    expireInSeconds: 14400,
  });
  await boss.createQueue("master-cleanup", {
    retryLimit: 60,
    retryDelay: 10,
    retryBackoff: true,
  });
  await boss.createQueue("image-render", {
    retryLimit: 2,
    retryDelay: 10,
    expireInSeconds: 600,
  });
  await boss.createQueue("track-ingest", {
    retryLimit: 2,
    retryDelay: 10,
    expireInSeconds: 600,
  });
  await boss.createQueue("track-cleanup", {
    retryLimit: 60,
    retryDelay: 10,
    retryBackoff: true,
  });
  await boss.createQueue("static-render", {
    retryLimit: 2,
    retryDelay: 10,
    expireInSeconds: 14400,
  });
  await boss.createQueue("static-cleanup", {
    retryLimit: 60,
    retryDelay: 10,
    retryBackoff: true,
  });
  await boss.createQueue("encode", {
    retryLimit: 2,
    retryDelay: 10,
    expireInSeconds: 14400,
  });
  await boss.createQueue("cleanup", {
    retryLimit: 60,
    retryDelay: 10,
    retryBackoff: true,
  });
  await boss.updateQueue("cleanup", {
    retryLimit: 60,
    retryDelay: 10,
    retryBackoff: true,
  });
}
