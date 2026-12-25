/**
 * All instants are stored in UTC. Display uses the tenant's timezone unless the
 * user has their own override (IMPLEMENTATION_PLAN §5).
 */
export function resolveDisplayTimeZone(
  tenantTimeZone: string,
  userTimeZone?: string | null,
): string {
  const tz = userTimeZone || tenantTimeZone;
  assertTimeZone(tz);
  return tz;
}

export function assertTimeZone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
  } catch {
    throw new RangeError(`Invalid IANA time zone: ${tz}`);
  }
}

/** Calendar date (YYYY-MM-DD) of an instant in a time zone, for example the attendance date. */
export function localDate(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
