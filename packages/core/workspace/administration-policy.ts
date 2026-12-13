import { config } from "../infrastructure/config.js";
export function administrationPolicy() {
  const standalone = config.administrationMode === "standalone";
  return {
    mode: config.administrationMode,
    canCreateOrganizations: standalone,
    canCreateEnvironments: standalone,
    canEditQuotas: standalone,
  };
}
export function assertStandaloneAdministration() {
  if (config.administrationMode !== "standalone")
    throw Object.assign(new Error("Managed by your service provider."), {
      statusCode: 403,
      code: "MANAGED_BY_OPERATOR",
    });
}
