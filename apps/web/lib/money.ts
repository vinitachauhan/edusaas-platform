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
