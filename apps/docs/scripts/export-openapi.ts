import { mkdir, writeFile } from "node:fs/promises";
import { buildApp } from "../../api/src/app.js";
import { pool } from "../../../packages/core/infrastructure/db.js";

// Register routes without opening a port or querying application data.
const app = await buildApp();
try {
  await app.ready();
  const schema = app.swagger();
  // The portable reference contains no installation-specific server address.
  if ("servers" in schema) delete schema.servers;
  const target = new URL("../schema/openapi.json", import.meta.url);
  await mkdir(new URL(".", target), { recursive: true });
  await writeFile(target, `${JSON.stringify(schema, null, 2)}\n`);
  console.log(
    `OpenAPI exported: ${Object.keys(schema.paths ?? {}).length} paths.`,
  );
} finally {
  await app.close();
  await pool.end();
}
