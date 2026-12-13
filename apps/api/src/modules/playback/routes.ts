import { embedRoutes } from "./embed.js";
import { sharingRoutes } from "./sharing.js";
import { mediaRoutes } from "./media.js";

export const playbackRoutePlugins = [embedRoutes, sharingRoutes, mediaRoutes];
