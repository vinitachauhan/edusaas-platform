/** DEDICATED_DATABASE_OWNER_URLS: {"<key>": "<owner url>"} for this region's dedicated databases. */
export function dedicatedOwnerUrls(): Record<string, string> {
  const raw = process.env.DEDICATED_DATABASE_OWNER_URLS;
  if (!raw) return {};
  const parsed = JSON.parse(raw) as Record<string, string>;
  for (const [k, v] of Object.entries(parsed))
    if (!/^[a-z][a-z0-9_]{1,30}$/.test(k) || typeof v !== 'string')
      throw new Error(`DEDICATED_DATABASE_OWNER_URLS: bad entry "${k}"`);
  return parsed;
}

export function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}
