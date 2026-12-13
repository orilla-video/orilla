import type { OverlayInput, OverlaySettings } from "../../contracts/mux.js";
import type { StoredInputInfo } from "./inputs.js";
import { validateSourceUrl } from "../../media/processing/ingest.js";
const keys = new Set([
  "width",
  "height",
  "horizontal_align",
  "vertical_align",
  "horizontal_margin",
  "vertical_margin",
  "opacity",
]);
export function validateOverlaySettings(
  value: unknown,
): asserts value is OverlaySettings {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid overlay settings.");
  for (const [key, setting] of Object.entries(value)) {
    if (!keys.has(key) || typeof setting !== "string" || setting.length > 32)
      throw new Error("Invalid overlay setting.");
    if (key === "horizontal_align") {
      if (!["left", "center", "right"].includes(setting))
        throw new Error("Invalid alignment.");
      continue;
    }
    if (key === "vertical_align") {
      if (!["top", "middle", "bottom"].includes(setting))
        throw new Error("Invalid alignment.");
      continue;
    }
    const match = /^(-?\d+(?:\.\d+)?)(%|px)$/.exec(setting);
    if (!match) throw new Error("Invalid overlay size.");
    const n = Number(match[1]);
    if (key === "opacity") {
      if (match[2] !== "%" || n < 0 || n > 100)
        throw new Error("Invalid opacity.");
    } else if (
      Math.abs(n) > (match[2] === "%" ? 400 : 8192) ||
      (!key.endsWith("_margin") && n <= 0)
    )
      throw new Error("Invalid overlay size.");
  }
}
export function initialOverlays(inputs: unknown = []): OverlayInput[] {
  if (inputs === undefined) return [];
  if (!Array.isArray(inputs)) throw new Error("Invalid inputs.");
  const result: OverlayInput[] = [];
  for (const input of inputs) {
    if (!input || typeof input !== "object" || !("overlay_settings" in input))
      continue;
    if (
      Object.keys(input).some(
        (k) => !["url", "overlay_settings"].includes(k),
      ) ||
      typeof input.url !== "string" ||
      input.url.length > 8192
    )
      throw new Error("Invalid overlay input.");
    validateOverlaySettings(input.overlay_settings);
    result.push({
      url: validateSourceUrl(input.url).href,
      overlay_settings: { ...input.overlay_settings },
    });
  }
  if (result.length > 5) throw new Error("At most five overlays.");
  return result;
}
export function overlaysFromInputInfo(
  info: StoredInputInfo[] | null | undefined = [],
) {
  return initialOverlays((info ?? []).map((i) => i.settings));
}
