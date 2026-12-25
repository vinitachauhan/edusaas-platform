import { describe, expect, it } from 'vitest';
import {
  DeviceClient,
  DeviceRequestError,
  localToIso,
  parseAttlog,
  parseCsv,
  parseOsmAnd,
  PUNCH_BATCH,
} from '../src';

describe('localToIso', () => {
  it('applies the terminal clock offset', () => {
    expect(localToIso('2026-12-24 08:01:02', '+05:30')).toBe('2026-12-24T02:31:02.000Z');
    expect(localToIso('2026-12-24 08:01', '-0500')).toBe('2026-12-24T13:01:00.000Z');
  });
  it('refuses impossible dates and bad offsets', () => {
    expect(localToIso('2026-02-31 08:00:00', '+05:30')).toBeNull();
    expect(localToIso('2026-12-24 08:00:00', 'IST')).toBeNull();
  });
});

describe('parseAttlog', () => {
  it('reads ZKTeco ATTLOG lines with status as direction', () => {
    const r = parseAttlog(
      [
        '    101\t2026-12-24 07:55:10\t1\t0\t0\t0',
        '102 2026-12-24 16:02:00 15 1 0',
        'garbage',
        '',
      ].join('\r\n'),
      '+05:30',
    );
    expect(r.items).toEqual([
      { code: '101', at: '2026-12-24T02:25:10.000Z', direction: 'in' },
      { code: '102', at: '2026-12-24T10:32:00.000Z', direction: 'out' },
    ]);
    expect(r.rejected).toEqual([{ line: 3, text: 'garbage', reason: 'not an ATTLOG line' }]);
  });
});

describe('parseCsv', () => {
  it('finds common headers, honours quotes and zones', () => {
    const r = parseCsv(
      [
        'Card No,Name,Punch Time,Status',
        '"A-1","Rao, Asha",2026-12-24 08:10:00,Check-In',
        'A-2,Ben,2026-12-24T03:00:00Z,out',
        ',Nobody,2026-12-24 08:00:00,in',
      ].join('\n'),
      { utcOffset: '+05:30' },
    );
    expect(r.items).toEqual([
      { code: 'A-1', at: '2026-12-24T02:40:00.000Z', direction: 'in' },
      { code: 'A-2', at: '2026-12-24T03:00:00.000Z', direction: 'out' },
    ]);
    expect(r.rejected[0]?.reason).toBe('no code');
  });
  it('reports a file without the columns it needs', () => {
    expect(parseCsv('a,b\n1,2', { utcOffset: '+00:00' }).rejected[0]?.reason).toBe(
      'no code or time column',
    );
  });
});

describe('parseOsmAnd', () => {
  it('reads a Traccar OsmAnd report (speed in knots)', () => {
    const r = parseOsmAnd(
      '/?id=bus7&lat=28.61&lon=77.21&timestamp=1766550000&speed=10&bearing=370&accuracy=8',
    );
    expect(r).toEqual({
      deviceId: 'bus7',
      fix: {
        latitude: 28.61,
        longitude: 77.21,
        at: new Date(1766550000 * 1000).toISOString(),
        speedKmh: 18.5,
        heading: 10,
        accuracyM: 8,
      },
    });
  });
  it('refuses reports without a usable position', () => {
    expect(parseOsmAnd('id=1&lat=95&lon=0')).toBeNull();
    expect(parseOsmAnd('id=1&lat=1')).toBeNull();
  });
});

describe('DeviceClient', () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  it('batches punches and sends the device key and tenant', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = new DeviceClient({
      baseUrl: 'http://api.test',
      tenantId: 't1',
      key: 'edd_abc',
      fetch: (async (url: URL, init: RequestInit) => {
        calls.push({ url: String(url), init });
        const n = (JSON.parse(String(init.body)) as { punches: unknown[] }).punches.length;
        return ok({ results: [], counts: { applied: n } });
      }) as unknown as typeof fetch,
    });
    const punches = Array.from({ length: PUNCH_BATCH + 3 }, (_, i) => ({
      code: String(i),
      at: '2026-12-24T03:00:00.000Z',
      direction: 'in' as const,
    }));
    const r = await client.pushPunches(punches);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('http://api.test/v1/devices/punches');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Device edd_abc');
    expect((calls[0]!.init.headers as Record<string, string>)['x-tenant-id']).toBe('t1');
    expect(r.counts.applied).toBe(PUNCH_BATCH + 3);
  });

  it('retries network errors and 5xx, never other 4xx', async () => {
    let n = 0;
    const slept: number[] = [];
    const flaky = new DeviceClient({
      baseUrl: 'http://api.test',
      tenantId: 't1',
      key: 'k',
      sleep: async (ms) => void slept.push(ms),
      fetch: (async () => {
        n++;
        if (n === 1) throw new TypeError('fetch failed');
        if (n === 2) return new Response('{}', { status: 503 });
        return ok({ results: [], counts: {} });
      }) as unknown as typeof fetch,
    });
    await flaky.pushPunches([{ code: '1', at: '2026-12-24T03:00:00.000Z', direction: 'in' }]);
    expect(n).toBe(3);
    expect(slept).toEqual([500, 1000]);

    let m = 0;
    const refused = new DeviceClient({
      baseUrl: 'http://api.test',
      tenantId: 't1',
      key: 'k',
      sleep: async () => undefined,
      fetch: (async () => {
        m++;
        return new Response(
          JSON.stringify({ error: { code: 'unauthorized', message: 'Device' } }),
          {
            status: 401,
          },
        );
      }) as unknown as typeof fetch,
    });
    await expect(
      refused.pushPunches([{ code: '1', at: '2026-12-24T03:00:00.000Z', direction: 'in' }]),
    ).rejects.toBeInstanceOf(DeviceRequestError);
    expect(m).toBe(1);
  });
});
