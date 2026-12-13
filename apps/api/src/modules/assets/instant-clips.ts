import { GetObjectCommand } from "@aws-sdk/client-s3";
import { s3 } from "../../../../../packages/core/infrastructure/storage.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import type { Asset } from "../../../../../packages/core/types.js";
import {
  parseClipParameters,
  hasClip,
  resolveClipWindow,
} from "../../../../../packages/core/assets/instant-clips.js";
import { apiError } from "../../shared/auth.js";
/** Resolve against the original primary presentation before media recursion changes its prefix. */
export async function loadClipWindow(
  asset: Asset,
  input: Record<string, unknown>,
) {
  try {
    const params = parseClipParameters(input);
    if (!hasClip(params)) return;
    const anchor = asset.output_files.find((f) => f.endsWith("/index.m3u8"));
    if (!anchor || !asset.output_prefix)
      throw new TypeError("Missing primary playlist.");
    const object = await s3.send(
      new GetObjectCommand({
        Bucket: config.bucket,
        Key: asset.output_prefix + "/" + anchor,
      }),
    );
    return resolveClipWindow(
      await object.Body!.transformToString(),
      params,
      Number(asset.duration),
    );
  } catch (error) {
    if (error instanceof TypeError)
      throw apiError(
        400,
        "invalid_parameters",
        "Invalid instant clip interval or presentation.",
      );
    throw error;
  }
}
