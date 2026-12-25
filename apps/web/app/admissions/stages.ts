import { t } from '@edusaas/i18n';

export const STAGES = [
  'enquiry',
  'visit',
  'test',
  'offer',
  'admitted',
  'rejected',
  'withdrawn',
] as const;
export type Stage = (typeof STAGES)[number];
/** The board's columns, in pipeline order; closed enquiries are listed separately. */
export const OPEN_STAGES: Stage[] = ['enquiry', 'visit', 'test', 'offer'];
export const SOURCES = ['walk_in', 'phone', 'website', 'referral', 'event', 'other'] as const;

export const stageText = (s: Stage) => t(`adm.stage.${s}`);
export const sourceText = (s: string | null) =>
  s && (SOURCES as readonly string[]).includes(s)
    ? t(`adm.source.${s as (typeof SOURCES)[number]}`)
    : '—';
