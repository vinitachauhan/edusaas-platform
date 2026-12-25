import { t } from '@edusaas/i18n';
import { ApiError } from '@edusaas/web-client';

/** A sentence for the person; server messages are already written for them. */
export function describeError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'network') return t('common.error.network');
    if (e.code === 'invalid_credentials') return t('auth.error.invalid');
    if (e.status === 429) return t('common.error.tooMany');
    return e.message || t('common.error.generic');
  }
  return t('common.error.generic');
}
