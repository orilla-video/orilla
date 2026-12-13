import { audioUploadRoutes } from "./audio-uploads.js";
import { textUploadRoutes } from "./text-uploads.js";
import { uploadRoutes } from "./uploads.js";

export const uploadsRoutePlugins = [
  audioUploadRoutes,
  textUploadRoutes,
  uploadRoutes,
];
