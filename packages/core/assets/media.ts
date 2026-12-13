import type { Variant } from "../types.js";
export const audioBitrate = (channels: number) =>
  Math.max(128000, channels * 64000);
/** Empty legacy geometry is unknown, so only explicit audio variants disable video capabilities. */
export function isAudioOnly(asset: { variants: Variant[] }) {
  return (
    asset.variants.length > 0 &&
    asset.variants.every((v) => v.width === 0 && v.height === 0)
  );
}
