import { t } from '@edusaas/i18n';
import { STATUSES, statusLabel } from '../../../lib/attendance';

export interface Summary {
  total: number;
  present: number;
  absent: number;
  late: number;
  half_day: number;
  excused: number;
  percent: number | null;
}

/** Days by status and the attendance percentage (late counts as attended, a half day as half). */
export function AttendanceSummary({ summary }: { summary: Summary }) {
  return (
    <>
      <p style={{ fontSize: 20, margin: '4px 0' }}>
        <strong>
          {summary.percent === null
            ? t('summary.noDays')
            : t('summary.percent', { percent: summary.percent })}
        </strong>
      </p>
      <p style={{ margin: '4px 0' }}>
        {t('summary.days', { count: summary.total })}
        {STATUSES.filter((s) => summary[s]).map((s) => ` · ${statusLabel(s)}: ${summary[s]}`)}
      </p>
    </>
  );
}
