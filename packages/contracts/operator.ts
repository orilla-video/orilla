export type OperatorLimits = {
  max_assets: number | null;
  max_active_ingests: number | null;
  max_source_bytes: number | null;
  max_derived_bytes: number | null;
};
export type OperatorProvision = {
  request_id: string;
  organization_name: string;
  environment_name: string;
  owner_user_id: string;
  limits: OperatorLimits;
};
export type OperatorAllocation = { revision: number; limits: OperatorLimits };
export type OperatorProvisioned = OperatorAllocation & {
  organization_id: string;
  environment_id: string;
};
export type OperatorCapabilities = {
  installation_id: string;
  mode: "standalone" | "managed";
  operator_api_version: 1;
  source_commit: string;
};
