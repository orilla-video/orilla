export type ResolutionTier = "1080p" | "1440p" | "2160p";
export function ResolutionSelect({
  value,
  onChange,
  disabled = false,
}: {
  value: ResolutionTier;
  onChange: (value: ResolutionTier) => void;
  disabled?: boolean;
}) {
  return (
    <label className="resolution-field">
      Maximum resolution
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as ResolutionTier)}
        disabled={disabled}
      >
        <option value="1080p">1080p · Full HD</option>
        <option value="1440p">1440p · QHD</option>
        <option value="2160p">2160p · 4K</option>
      </select>
      <span className="field-help">
        Smaller videos keep their original resolution.
      </span>
    </label>
  );
}
