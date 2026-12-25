import { describe, expect, it } from 'vitest';
import { overall, renderStatusPage, statusSchema } from '../src/index';

const base = {
  updatedAt: '2026-12-25T06:00:00Z',
  components: [
    { name: 'Web app', group: 'Everywhere', state: 'operational' },
    { name: 'India API', group: 'India', state: 'operational' },
  ],
};

describe('status page (ADR 0015 section 10)', () => {
  it('says all is well when every component is operational', () => {
    const html = renderStatusPage(base);
    expect(html).toContain('All systems operational');
    expect(html).toContain('<html lang="en">');
    expect(html).not.toContain('<script');
  });

  it('headlines the worst component and lists open incidents first', () => {
    const s = {
      ...base,
      components: [
        { name: 'Web app', group: 'Everywhere', state: 'operational' },
        { name: 'India API', group: 'India', state: 'partial_outage' },
      ],
      incidents: [
        {
          title: 'Slow results page in India',
          impact: 'major',
          components: ['India API'],
          updates: [
            { at: '2026-12-25T05:00:00Z', status: 'investigating', message: 'Looking into it.' },
            { at: '2026-12-25T05:20:00Z', status: 'identified', message: 'Database load.' },
          ],
        },
      ],
    };
    expect(overall(statusSchema.parse(s)).state).toBe('partial_outage');
    const html = renderStatusPage(s);
    expect(html).toContain('Some systems are unavailable');
    expect(html.indexOf('identified')).toBeLessThan(html.indexOf('investigating'));
  });

  it('escapes what the on-call engineer writes', () => {
    const html = renderStatusPage({
      ...base,
      incidents: [
        {
          title: '<img src=x onerror=alert(1)>',
          impact: 'minor',
          updates: [{ at: '2026-12-25T05:00:00Z', status: 'resolved', message: '"quoted" & <b>' }],
          resolvedAt: '2026-12-25T05:30:00Z',
        },
      ],
    });
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&quot;quoted&quot; &amp; &lt;b&gt;');
  });

  it('refuses a malformed file', () => {
    expect(() => renderStatusPage({ ...base, components: [] })).toThrow();
    expect(() =>
      renderStatusPage({ ...base, components: [{ name: 'x', group: 'y', state: 'fine' }] }),
    ).toThrow();
  });
});
