import { useId } from "react";
export function AudioNormalization({
  value,
  onChange,
  disabled = false,
  locked = false,
  unverified = false,
}: {
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  locked?: boolean;
  unverified?: boolean;
}) {
  const help = useId();
  return (
    <div className="audio-normalization">
      <label>
        <input
          type="checkbox"
          checked={value}
          onChange={(e) => onChange(e.target.checked)}
          disabled={disabled || locked}
          aria-describedby={help}
        />
        Normalize audio volume
      </label>
      <p id={help} className="field-help">
        {unverified
          ? "First verify the settings with “Resume” or choose “Upload another file”."
          : locked
            ? "This upload's setting is preserved. The original remains unchanged."
            : "Adjusts audio for more consistent playback volume. The original is preserved. Set this when creating the asset."}
      </p>
    </div>
  );
}
