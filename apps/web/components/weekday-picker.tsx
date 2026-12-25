'use client';

import { WEEKDAYS, weekdayName } from '../lib/org';

/** Days of the week as checkboxes in one fieldset (ISO numbering, Monday first). */
export function WeekdayPicker({
  legend,
  value,
  onChange,
  disabled,
}: {
  legend: string;
  value: number[];
  onChange: (days: number[]) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset style={{ border: 'none', padding: 0, margin: '0 0 16px' }}>
      <legend style={{ fontWeight: 600, marginBottom: 6 }}>{legend}</legend>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {WEEKDAYS.map((d) => (
          <label key={d} style={{ display: 'flex', gap: 6, alignItems: 'center', minHeight: 44 }}>
            <input
              type="checkbox"
              checked={value.includes(d)}
              disabled={disabled}
              onChange={(e) =>
                onChange(
                  e.target.checked
                    ? [...value, d].sort((a, b) => a - b)
                    : value.filter((x) => x !== d),
                )
              }
            />
            <span aria-hidden="true">{weekdayName(d)}</span>
            <span className="eds-sr-only">{weekdayName(d, 'long')}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export const weekdayList = (days: number[]) => days.map((d) => weekdayName(d)).join(', ');
