import type { NestExpressApplication } from '@nestjs/platform-express';
import type { ControlEnv } from './env';

/** Money is held as bigint minor units; JSON carries it as a decimal string. */
export const bigintReplacer = (_key: string, value: unknown) =>
  typeof value === 'bigint' ? value.toString() : value;

/** Shared by main.ts and the integration harness so both serve the same API. */
export function configureControlApp(app: NestExpressApplication, env: ControlEnv): void {
  app.set('trust proxy', env.APP_ENV === 'local' ? false : 1);
  app.set('json replacer', bigintReplacer);
  const admin = { origin: [new URL(env.ADMIN_APP_URL).origin], credentials: true };
  // The public status page and help articles are readable from anywhere, without cookies.
  const open = { origin: '*', credentials: false, methods: ['GET', 'POST'] };
  app.enableCors((req: { url?: string }, cb: (e: Error | null, o: object) => void) =>
    cb(null, req.url?.startsWith('/v1/public/') ? open : admin),
  );
}
