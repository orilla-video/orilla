import { trackRoutes } from "./tracks.js";
import { audioTrackRoutes } from "./audio-tracks.js";

export const tracksRoutePlugins = [trackRoutes, audioTrackRoutes];
