'use client';

/** A set of choices as checkboxes in one fieldset (allergies, diets, what food contains). */
export function TagPicker({
  legend,
  hint,
  options,
  value,
  onChange,
  disabled,
}: {
  legend: string;
  hint?: string;
  options: readonly { value: string; label: string }[];
  value: readonly string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset style={{ border: 'none', padding: 0, margin: '0 0 16px' }}>
      <legend style={{ fontWeight: 600, marginBottom: 6 }}>{legend}</legend>
      {hint && <p style={{ margin: '0 0 6px', color: 'var(--eds-muted, #555)' }}>{hint}</p>}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {options.map((o) => (
          <label
            key={o.value}
            style={{ display: 'flex', gap: 6, alignItems: 'center', minHeight: 44 }}
          >
            <input
              type="checkbox"
              checked={value.includes(o.value)}
              disabled={disabled}
              onChange={(e) =>
                onChange(
                  e.target.checked
                    ? options.map((x) => x.value).filter((v) => v === o.value || value.includes(v))
                    : value.filter((v) => v !== o.value),
                )
              }
            />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
