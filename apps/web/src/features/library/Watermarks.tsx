import { useId } from "react";
import type {
  OverlayInput,
  OverlaySettings,
} from "../../../../../packages/contracts/mux";
export type { OverlayInput };
export function validateWatermarks(value: OverlayInput[]): OverlayInput[] {
  if (value.length > 5) throw Error("You can add up to five watermarks.");
  return value.map((input) => {
    let url: URL;
    try {
      url = new URL(input.url.trim());
    } catch {
      throw Error("Enter an image URL for each watermark.");
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash
    )
      throw Error(
        "Use an HTTP(S) image URL without credentials or a fragment.",
      );
    return { url: url.href, overlay_settings: { ...input.overlay_settings } };
  });
}
export function Watermarks({
  value,
  onChange,
  disabled = false,
  locked = false,
  unverified = false,
}: {
  value: OverlayInput[];
  onChange: (value: OverlayInput[]) => void;
  disabled?: boolean;
  locked?: boolean;
  unverified?: boolean;
}) {
  const id = useId(),
    blocked = disabled || locked;
  const patch = (index: number, settings: Partial<OverlaySettings>) =>
    onChange(
      value.map((item, i) =>
        i === index
          ? {
              ...item,
              overlay_settings: { ...item.overlay_settings, ...settings },
            }
          : item,
      ),
    );
  return (
    <section className="watermarks" aria-labelledby={id}>
      <div className="form-actions">
        <h3 id={id}>Watermarks</h3>
        <button
          type="button"
          className="secondary"
          disabled={blocked || value.length >= 5}
          onClick={() =>
            onChange([
              ...value,
              {
                url: "",
                overlay_settings: {
                  width: "25%",
                  horizontal_align: "right",
                  vertical_align: "bottom",
                  horizontal_margin: "2%",
                  vertical_margin: "2%",
                },
              },
            ])
          }
        >
          Add watermark
        </button>
      </div>
      <p className="field-help">
        {unverified
          ? "Verify the settings with “Resume” before continuing."
          : locked
            ? "This upload's watermarks are preserved."
            : "Optional: PNG or JPEG images by URL. Burned into the video and its downloads. Video only."}
      </p>
      {value.map((item, index) => {
        const n = index + 1,
          s = item.overlay_settings;
        return (
          <fieldset key={index} disabled={blocked} className="watermark-fields">
            <legend>Watermark {n}</legend>
            <label>
              Image URL {n}
              <input
                type="url"
                required
                value={item.url}
                maxLength={8192}
                autoComplete="off"
                placeholder="https://example.com/logo.png"
                onChange={(event) =>
                  onChange(
                    value.map((entry, i) =>
                      i === index
                        ? { ...entry, url: event.target.value }
                        : entry,
                    ),
                  )
                }
              />
            </label>
            <details>
              <summary>Size and position</summary>
              <div className="watermark-settings">
                {(
                  [
                    "width",
                    "height",
                    "horizontal_margin",
                    "vertical_margin",
                    "opacity",
                  ] as const
                ).map((key) => {
                  const label = {
                    width: "Width",
                    height: "Height",
                    horizontal_margin: "Horizontal margin",
                    vertical_margin: "Vertical margin",
                    opacity: "Opacity",
                  }[key];
                  return (
                    <label key={key}>
                      {label} {n}
                      <input
                        value={s[key] ?? ""}
                        maxLength={32}
                        placeholder={
                          key === "opacity"
                            ? "100%"
                            : key === "height"
                              ? "Proportional"
                              : "25% or 80px"
                        }
                        onChange={(event) => {
                          const next = { ...s };
                          if (event.target.value)
                            next[key] = event.target.value;
                          else delete next[key];
                          onChange(
                            value.map((entry, i) =>
                              i === index
                                ? { ...entry, overlay_settings: next }
                                : entry,
                            ),
                          );
                        }}
                      />
                    </label>
                  );
                })}
                <label>
                  Horizontal alignment {n}
                  <select
                    value={s.horizontal_align ?? "left"}
                    onChange={(event) =>
                      patch(index, {
                        horizontal_align: event.target
                          .value as OverlaySettings["horizontal_align"],
                      })
                    }
                  >
                    <option value="left">Left</option>
                    <option value="center">Center</option>
                    <option value="right">Right</option>
                  </select>
                </label>
                <label>
                  Vertical alignment {n}
                  <select
                    value={s.vertical_align ?? "top"}
                    onChange={(event) =>
                      patch(index, {
                        vertical_align: event.target
                          .value as OverlaySettings["vertical_align"],
                      })
                    }
                  >
                    <option value="top">Top</option>
                    <option value="middle">Center</option>
                    <option value="bottom">Bottom</option>
                  </select>
                </label>
              </div>
              <p className="field-help">
                Sizes and margins in % or px; opacity between 0% and 100%. Leave
                height blank to preserve proportions. Images are applied in the
                listed order.
              </p>
            </details>
            <button
              type="button"
              className="text-button"
              aria-label={`Remove watermark ${n}`}
              onClick={() => onChange(value.filter((_, i) => i !== index))}
            >
              Remove image
            </button>
          </fieldset>
        );
      })}
    </section>
  );
}
