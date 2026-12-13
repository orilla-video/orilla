export { DATA_VIEW_EXPORT_QUEUE } from "./infrastructure/queue-names.js";
export const DATA_VIEW_EXPORT_LEASE_SECONDS = 300;
export const DATA_VIEW_EXPORT_GRANT_SECONDS = 900;
export interface DataViewExportJob {
  exportId: string;
  generation: string;
}
