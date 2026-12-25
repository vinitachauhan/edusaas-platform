import { describe, expect, it } from 'vitest';
import { IntlMessageFormat } from 'intl-messageformat';
import en from '../src/locales/en.json';
import { t } from '../src/index';

describe('i18n', () => {
  it('formats plurals', () => {
    expect(t('students.count', { count: 0 })).toBe('No students');
    expect(t('students.count', { count: 1 })).toBe('1 student');
    expect(t('students.count', { count: 1200 })).toBe('1,200 students');
  });

  it('falls back to English for unknown locales', () => {
    expect(t('common.signIn', undefined, 'xx')).toBe('Sign in');
  });

  it('every English message is valid ICU', () => {
    for (const [key, msg] of Object.entries(en)) {
      expect(() => new IntlMessageFormat(msg, 'en'), key).not.toThrow();
    }
  });
});
