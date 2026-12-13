import { compatibleTrackRoutes } from "./tracks.js";
import { compatibleRenditionRoutes } from "./renditions.js";
import { compatibleLegacyMP4Routes } from "./legacy-mp4.js";
import { compatibleRestrictionRoutes } from "./restrictions.js";
import { compatibleVideoRoutes } from "./video.js";
import { compatibleUploadRoutes } from "./uploads.js";
import { compatibleSigningRoutes } from "./signing.js";
import { compatibleSystemRoutes } from "./system.js";
import { compatibleInputRoutes } from "./inputs.js";
import { compatibleMediaRoutes } from "./media.js";
import { compatibleImageRoutes } from "./images.js";
import { compatibleWebhookRoutes } from "./webhooks.js";
import { compatibleDeliveryUsageRoutes } from "./delivery-usage.js";

export const compatibilityRoutePlugins = [
  compatibleTrackRoutes,
  compatibleRenditionRoutes,
  compatibleLegacyMP4Routes,
  compatibleRestrictionRoutes,
  compatibleVideoRoutes,
  compatibleUploadRoutes,
  compatibleSigningRoutes,
  compatibleSystemRoutes,
  compatibleInputRoutes,
  compatibleMediaRoutes,
  compatibleImageRoutes,
  compatibleWebhookRoutes,
  compatibleDeliveryUsageRoutes,
];
