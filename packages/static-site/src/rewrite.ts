import { readFileSync } from 'node:fs';

type Rewrite = (event: { request: { uri: string } }) => { uri: string };

let fn: Rewrite | undefined;

/** The CloudFront viewer-request function, run here exactly as the CDN runs it. */
export function rewriteUri(uri: string): string {
  fn ??= new Function(
    `${readFileSync(new URL('../cloudfront/site-rewrite.js', import.meta.url), 'utf8')}\nreturn handler;`,
  )() as Rewrite;
  return fn({ request: { uri } }).uri;
}
