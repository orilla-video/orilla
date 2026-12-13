import { readFile } from "node:fs/promises";
import { backfillNativeAssets } from "../packages/core/assets/native-assets.js";
import { pool } from "../packages/core/infrastructure/db.js";
import {
  config,
  requireConfig,
} from "../packages/core/infrastructure/config.js";
import { s3 } from "../packages/core/infrastructure/storage.js";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
} from "@aws-sdk/client-s3";
requireConfig();
await pool.query(await readFile("packages/core/schema.sql", "utf8"));
let adopted = 0,
  batch: number;
do {
  batch = await backfillNativeAssets();
  adopted += batch;
} while (batch > 0);
console.log(
  `Historical assets adopted into SDK namespace: ${adopted}; busy rows retry through reconciliation.`,
);
try {
  await s3.send(new HeadBucketCommand({ Bucket: config.bucket }));
} catch {
  await s3.send(new CreateBucketCommand({ Bucket: config.bucket }));
}
await s3.send(
  new PutBucketCorsCommand({
    Bucket: config.bucket,
    CORSConfiguration: {
      CORSRules: [
        {
          AllowedOrigins: config.webOrigins,
          AllowedMethods: ["GET", "PUT", "POST", "DELETE", "HEAD"],
          AllowedHeaders: ["*"],
          ExposeHeaders: ["ETag", "Content-Length"],
          MaxAgeSeconds: 300,
        },
      ],
    },
  }),
);
await pool.end();
console.log("Database schema and private S3 bucket initialized.");
