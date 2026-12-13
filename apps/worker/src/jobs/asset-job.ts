/** Generation fences prevent stale encoding/cleanup attempts from publishing changes. */
export type AssetJob = { assetId: string; generation: number };

export { encodingLeaseMinutes } from "../../../../packages/core/assets/processing-state.js";
