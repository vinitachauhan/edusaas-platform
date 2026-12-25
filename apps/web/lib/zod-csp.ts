import { config } from 'zod';

/**
 * Zod compiles parsers with `Function` when it may. The script policy forbids that
 * (docs/security/findings.md F-03), and Zod's probe for it would be reported as a
 * violation on every live-class page; jitless skips the probe and uses the interpreter.
 * Imported for its effect by every module that loads @edusaas/media in the browser.
 */
config({ jitless: true });
