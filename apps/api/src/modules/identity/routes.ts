import { dashboardAuthRoutes } from "./auth.js";
import { passwordRecoveryRoutes } from "./password-recovery.js";
import { mfaRoutes } from "./mfa.js";
import { mfaLoginRoutes } from "./mfa-login.js";
import { analyticsPresetRoutes } from "./analytics-presets.js";

export const identityRoutePlugins = [
  dashboardAuthRoutes,
  passwordRecoveryRoutes,
  mfaRoutes,
  mfaLoginRoutes,
  analyticsPresetRoutes,
];
