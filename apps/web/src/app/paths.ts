export const workspacePages = [
  "library",
  "analytics",
  "usage",
  "environments",
  "team",
  "tokens",
  "webhooks",
  "account",
] as const;
export type WorkspacePage = (typeof workspacePages)[number];
export function workspacePath(
  organizationId: string,
  environmentId: string,
  page: WorkspacePage = "library",
) {
  return `/organizations/${encodeURIComponent(organizationId)}/environments/${encodeURIComponent(environmentId)}/${page}`;
}
export function assetPath(
  organizationId: string,
  environmentId: string,
  assetId: string,
) {
  return (
    workspacePath(organizationId, environmentId) +
    `/${encodeURIComponent(assetId)}`
  );
}
