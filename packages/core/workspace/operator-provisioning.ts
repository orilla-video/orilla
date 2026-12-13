import { randomUUID, createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type {
  OperatorProvision,
  OperatorProvisioned,
} from "../../contracts/operator.js";
import { config } from "../infrastructure/config.js";
import { recheckOperator, operatorError } from "./operator-credentials.js";
import {
  applyAllocation,
  canonicalLimits,
  operatorAudit,
} from "./operator-allocations.js";
export async function provisionEnvironment(
  db: PoolClient,
  id: string,
  input: OperatorProvision,
): Promise<OperatorProvisioned> {
  input = {
    ...input,
    request_id: input.request_id.toLowerCase(),
    owner_user_id: input.owner_user_id.toLowerCase(),
  };
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `operator-provision:${config.installationId}:${input.request_id}`,
  ]);
  await recheckOperator(db, id, "provision");
  const payloadHash = createHash("sha256")
    .update(
      JSON.stringify([
        input.organization_name,
        input.environment_name,
        input.owner_user_id,
        canonicalLimits(input.limits),
      ]),
    )
    .digest("hex");
  const old = (
    await db.query(
      "SELECT * FROM operator_provisions WHERE installation_id=$1 AND request_id=$2",
      [config.installationId, input.request_id],
    )
  ).rows[0];
  if (old) {
    if (old.payload_hash !== payloadHash)
      throw operatorError(
        409,
        "PROVISION_CONFLICT",
        "Request ID already used for different provisioning settings.",
      );
    if (
      !(
        await db.query(
          "SELECT 1 FROM environments WHERE id=$1 AND organization_id=$2",
          [old.result.environment_id, old.result.organization_id],
        )
      ).rowCount
    )
      throw operatorError(
        410,
        "PROVISION_REMOVED",
        "The provisioned environment was removed.",
      );
    return old.result;
  }
  if (
    !(
      await db.query(
        "SELECT id FROM dashboard_users WHERE id=$1 FOR KEY SHARE",
        [input.owner_user_id],
      )
    ).rowCount
  )
    throw operatorError(404, "NOT_FOUND", "Core owner account not found.");
  const organization_id = randomUUID(),
    environment_id = randomUUID();
  await db.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
    organization_id,
    input.organization_name,
  ]);
  await db.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",
    [organization_id, input.owner_user_id],
  );
  await db.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    environment_id,
    input.environment_name,
  ]);
  await db.query(
    "INSERT INTO environments(id,organization_id,name,type) VALUES($1,$2,$3,'production')",
    [environment_id, organization_id, input.environment_name],
  );
  const allocation = await applyAllocation(db, id, environment_id, {
    revision: 1,
    limits: input.limits,
  });
  const result = { organization_id, environment_id, ...allocation };
  await db.query(
    "INSERT INTO operator_provisions(installation_id,request_id,payload_hash,result) VALUES($1,$2,$3,$4)",
    [config.installationId, input.request_id, payloadHash, result],
  );
  await operatorAudit(db, id, environment_id, "provision", 1);
  return result;
}
