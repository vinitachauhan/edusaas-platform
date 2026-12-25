'use client';

import { t } from '@edusaas/i18n';
import { Button, SelectField, TextField } from '@edusaas/ui';
import { WEEKDAYS, weekdayName } from '../lib/org';

export interface TimeWindow {
  weekday: number;
  start: string;
  end: string;
}

/** Weekly time windows (office hours): a day, a start and an end per row, up to 21. */
export function WindowsEditor({
  value,
  onChange,
}: {
  value: TimeWindow[];
  onChange: (v: TimeWindow[]) => void;
}) {
  const set = (i: number, patch: Partial<TimeWindow>) =>
    onChange(value.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div style={{ marginBottom: 16 }}>
      {!value.length && <p>{t('chat.noWindows')}</p>}
      {value.map((w, i) => (
        <fieldset
          key={i}
          style={{
            border: 0,
            padding: 0,
            margin: 0,
            display: 'flex',
            gap: 8,
            flexWrap: 'wrap',
            alignItems: 'flex-end',
          }}
        >
          <legend className="eds-sr-only">{t('chat.window', { n: i + 1 })}</legend>
          <SelectField
            label={t('chat.day')}
            value={String(w.weekday)}
            onChange={(e) => set(i, { weekday: Number(e.target.value) })}
            options={WEEKDAYS.map((d) => ({ value: String(d), label: weekdayName(d, 'long') }))}
          />
          <TextField
            label={t('chat.from')}
            type="time"
            value={w.start}
            onChange={(e) => set(i, { start: e.target.value })}
            required
          />
          <TextField
            label={t('chat.to')}
            type="time"
            value={w.end}
            onChange={(e) => set(i, { end: e.target.value })}
            required
          />
          <Button variant="secondary" onClick={() => onChange(value.filter((_, j) => j !== i))}>
            {t('common.remove')}
          </Button>
        </fieldset>
      ))}
      <Button
        variant="secondary"
        disabled={value.length >= 21}
        onClick={() => onChange([...value, { weekday: 1, start: '15:00', end: '16:00' }])}
      >
        {t('chat.addWindow')}
      </Button>
    </div>
  );
}
