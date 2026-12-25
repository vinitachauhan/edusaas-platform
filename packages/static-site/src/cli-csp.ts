import { injectCspInto } from './inject-dir';

// eds-site-csp <export dir>: run after `next build` (output: 'export').
const root = process.argv[2] ?? 'out';
injectCspInto(root).then(
  (n) => console.log(`CSP script hashes added to ${n} pages in ${root}`),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
