import { mkdir, writeFile, access } from "node:fs/promises";
import { randomBytes } from "node:crypto";
await mkdir(".local", { recursive: true, mode: 0o700 });
try {
  await access(".local/runtime.json");
  console.log("Local configuration already exists.");
  process.exit(0);
} catch {}
const dbPassword = randomBytes(24).toString("hex");
const accessKey = randomBytes(12).toString("hex");
const secretKey = randomBytes(32).toString("hex");
const runtime = {
  DATABASE_URL: `postgres://video:${dbPassword}@127.0.0.1:5548/video`,
  S3_ENDPOINT: "http://127.0.0.1:8338",
  S3_ACCESS_KEY: accessKey,
  S3_SECRET_KEY: secretKey,
  S3_BUCKET: "video",
  SIGNING_SECRET: randomBytes(32).toString("hex"),
};
await writeFile(".local/runtime.json", JSON.stringify(runtime, null, 2), {
  mode: 0o600,
});
await writeFile(".local/compose.env", `POSTGRES_PASSWORD=${dbPassword}\n`, {
  mode: 0o600,
});
await writeFile(
  ".local/s3.json",
  JSON.stringify({
    identities: [
      {
        name: "video-service",
        credentials: [{ accessKey, secretKey }],
        actions: ["Admin", "Read", "Write", "List", "Tagging"],
      },
    ],
  }),
  { mode: 0o600 },
);
console.log(
  "Private configuration written under .local/. Credentials are not printed.",
);
