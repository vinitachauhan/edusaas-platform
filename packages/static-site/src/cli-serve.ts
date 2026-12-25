import { parseArgs } from 'node:util';
import type { Site } from './headers';
import { createSiteServer } from './serve';

// eds-site-serve <export dir> --port 3000 --site web|admin
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { port: { type: 'string', default: '3000' }, site: { type: 'string', default: 'web' } },
});
const site = values.site as Site;
if (site !== 'web' && site !== 'admin') throw new Error('--site must be web or admin');
const root = positionals[0] ?? 'out';
const port = Number(values.port);
const server = createSiteServer(root, site).listen(port, () =>
  console.log(`Serving ${root} as the ${site} site on http://localhost:${port}`),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => server.close(() => process.exit(0)));
