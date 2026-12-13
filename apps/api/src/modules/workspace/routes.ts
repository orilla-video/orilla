import { dashboardManageRoutes } from "./manage.js";
import { dashboardInvitationRoutes } from "./invitations.js";
import { environmentQuotaRoutes } from "./quotas.js";

export const workspaceRoutePlugins = [
  dashboardManageRoutes,
  dashboardInvitationRoutes,
  environmentQuotaRoutes,
];
