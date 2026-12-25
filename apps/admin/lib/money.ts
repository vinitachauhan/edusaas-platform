/** Minor units (string from the API) as a localised amount: ₹12,500.00 or $150.00. */
export function money(minor: string | number | null | undefined, currency: string): string {
  if (minor === null || minor === undefined || minor === '') return '—';
  const value = Number(minor) / 100;
  return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    style: 'currency',
    currency,
  }).format(value);
}

export const day = (v: string | null | undefined) =>
  v ? new Date(v).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '—';

/** "1.50" ⇄ "150" minor units for USD inputs in the console. */
export const toMajor = (minor: string | null | undefined) =>
  minor === null || minor === undefined || minor === '' ? '' : (Number(minor) / 100).toFixed(2);
export const toMinor = (major: string): string | null => {
  const v = major.trim();
  if (!v) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(v)) throw new Error('invalid');
  const [whole, frac = ''] = v.split('.');
  return String(Number(whole) * 100 + Number(frac.padEnd(2, '0')));
};
