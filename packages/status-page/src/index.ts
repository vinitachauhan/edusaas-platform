import { z } from '@edusaas/config';

/**
 * The public status page (ADR 0015 section 10). The on-call engineer edits
 * status/status.json; this renders it to one static page: no JavaScript, no
 * external requests, readable on any phone, and hosted apart from the product.
 */

export const COMPONENT_STATES = [
  'operational',
  'degraded',
  'partial_outage',
  'major_outage',
  'maintenance',
] as const;
export type ComponentState = (typeof COMPONENT_STATES)[number];

const iso = z.iso.datetime({ offset: true });

export const statusSchema = z.object({
  updatedAt: iso,
  components: z
    .array(
      z.object({
        name: z.string().min(1).max(60),
        group: z.string().min(1).max(40),
        state: z.enum(COMPONENT_STATES),
      }),
    )
    .min(1),
  incidents: z
    .array(
      z.object({
        title: z.string().min(1).max(120),
        impact: z.enum(['minor', 'major', 'critical', 'maintenance']),
        components: z.array(z.string()).default([]),
        resolvedAt: iso.nullable().default(null),
        updates: z
          .array(
            z.object({
              at: iso,
              status: z.enum([
                'investigating',
                'identified',
                'monitoring',
                'resolved',
                'scheduled',
                'in_progress',
                'completed',
              ]),
              message: z.string().min(1).max(2000),
            }),
          )
          .min(1),
      }),
    )
    .default([]),
});
export type Status = z.infer<typeof statusSchema>;

const LABEL: Record<ComponentState, string> = {
  operational: 'Operational',
  degraded: 'Degraded performance',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
  maintenance: 'Under maintenance',
};
const RANK: Record<ComponentState, number> = {
  operational: 0,
  maintenance: 1,
  degraded: 2,
  partial_outage: 3,
  major_outage: 4,
};

const esc = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const when = (at: string) =>
  `<time datetime="${esc(at)}">${esc(new Date(at).toISOString().replace('T', ' ').slice(0, 16))} UTC</time>`;

/** The headline: the worst state of any component. */
export function overall(status: Status): { state: ComponentState; text: string } {
  const worst = status.components.reduce<ComponentState>(
    (w, c) => (RANK[c.state] > RANK[w] ? c.state : w),
    'operational',
  );
  const text =
    worst === 'operational'
      ? 'All systems operational'
      : worst === 'maintenance'
        ? 'Scheduled maintenance in progress'
        : worst === 'degraded'
          ? 'Some systems are slower than usual'
          : worst === 'partial_outage'
            ? 'Some systems are unavailable'
            : 'Major outage';
  return { state: worst, text };
}

export function renderStatusPage(input: unknown, opts: { product?: string } = {}): string {
  const status = statusSchema.parse(input);
  const product = opts.product ?? 'EduSaaS';
  const head = overall(status);
  const groups = [...new Set(status.components.map((c) => c.group))];
  const open = status.incidents.filter((i) => !i.resolvedAt);
  const past = status.incidents
    .filter((i) => i.resolvedAt)
    .sort((a, b) => b.resolvedAt!.localeCompare(a.resolvedAt!))
    .slice(0, 20);
  const incident = (i: Status['incidents'][number]) => `
      <article class="incident ${esc(i.impact)}">
        <h3>${esc(i.title)}</h3>
        ${i.components.length ? `<p class="affected">Affects: ${i.components.map(esc).join(', ')}</p>` : ''}
        <ol class="updates">
          ${[...i.updates]
            .sort((a, b) => b.at.localeCompare(a.at))
            .map(
              (u) =>
                `<li><strong>${esc(u.status.replace('_', ' '))}</strong> ${when(u.at)}<p>${esc(u.message)}</p></li>`,
            )
            .join('\n          ')}
        </ol>
      </article>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(product)} status</title>
  <style>
    :root { color-scheme: light dark; --ok: #1a7f37; --warn: #9a6700; --bad: #cf222e; --info: #0969da; }
    body { font: 16px/1.5 system-ui, sans-serif; max-width: 46rem; margin: 0 auto; padding: 1.5rem 1rem; }
    .banner { padding: 1rem 1.25rem; border-radius: .5rem; color: #fff; font-weight: 600; font-size: 1.2rem; }
    .operational { background: var(--ok); } .maintenance { background: var(--info); }
    .degraded { background: var(--warn); } .partial_outage, .major_outage { background: var(--bad); }
    ul.components { list-style: none; padding: 0; } ul.components li { display: flex; justify-content: space-between; gap: 1rem; padding: .6rem 0; border-bottom: 1px solid #8884; }
    .state { font-weight: 600; } .state.operational { color: var(--ok); background: none; } .state.maintenance { color: var(--info); background: none; }
    .state.degraded { color: var(--warn); background: none; } .state.partial_outage, .state.major_outage { color: var(--bad); background: none; }
    .incident { border-left: 4px solid var(--warn); padding-left: 1rem; margin: 1.5rem 0; }
    .incident.major, .incident.critical { border-color: var(--bad); } .incident.maintenance { border-color: var(--info); }
    ol.updates { list-style: none; padding: 0; } ol.updates p { margin: .25rem 0 1rem; }
    footer { margin-top: 3rem; font-size: .9rem; opacity: .8; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(product)} status</h1>
    <p class="banner ${head.state}" role="status">${esc(head.text)}</p>
  </header>
  <main>
    ${
      open.length
        ? `<section aria-labelledby="now"><h2 id="now">Current incidents</h2>${open.map(incident).join('')}</section>`
        : ''
    }
    ${groups
      .map(
        (g) => `<section aria-labelledby="g-${esc(g.replace(/\W+/g, '-'))}">
      <h2 id="g-${esc(g.replace(/\W+/g, '-'))}">${esc(g)}</h2>
      <ul class="components">
        ${status.components
          .filter((c) => c.group === g)
          .map(
            (c) =>
              `<li><span>${esc(c.name)}</span><span class="state ${c.state}">${LABEL[c.state]}</span></li>`,
          )
          .join('\n        ')}
      </ul>
    </section>`,
      )
      .join('\n    ')}
    ${
      past.length
        ? `<section aria-labelledby="past"><h2 id="past">Past incidents</h2>${past.map(incident).join('')}</section>`
        : ''
    }
  </main>
  <footer>Last updated ${when(status.updatedAt)}. Times are in UTC. This page is hosted apart from ${esc(product)}, so it stays up when we do not.</footer>
</body>
</html>
`;
}
