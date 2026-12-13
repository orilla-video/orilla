import { writeFile } from "node:fs/promises";
import { pool } from "../packages/core/infrastructure/db.js";
import {
  issueOperatorCredential,
  revokeOperatorCredential,
} from "../packages/core/workspace/operator-credentials.js";
let created: string | undefined;
try {
  const [action, target, ...label] = process.argv.slice(2);
  if (action === "issue" && target && label.length) {
    const credential = await issueOperatorCredential(label.join(" "));
    created = credential.id;
    await writeFile(target, JSON.stringify(credential) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    console.log("Operator credential saved to the requested private file.");
  } else if (action === "revoke" && /^[0-9a-f-]{36}$/i.test(target ?? "")) {
    await revokeOperatorCredential(target);
    console.log("Operator credential revoked.");
  } else
    throw new Error(
      "Usage: operator:credential issue <new-private-file> <label> | revoke <credential-id>",
    );
} catch (error) {
  if (created) await revokeOperatorCredential(created);
  console.error(
    error instanceof Error
      ? error.message
      : "Operator credential command failed.",
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
