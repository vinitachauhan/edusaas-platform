import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { cacheControl, type Site, SITE_HEADERS } from './headers';
import { rewriteUri } from './rewrite';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

/**
 * Serves an exported site the way production does (S3 behind CloudFront): the same
 * address rewrite, the same headers, 404.html for anything missing. GET and HEAD only.
 */
export function createSiteServer(root: string, site: Site): Server {
  const base = path.resolve(root);
  const send = async (uri: string) => {
    const file = path.resolve(base, '.' + decodeURIComponent(rewriteUri(uri)));
    if (!file.startsWith(base + path.sep)) return null;
    try {
      return { file, body: await readFile(file) };
    } catch {
      return null;
    }
  };
  return createServer((req, res) => {
    void (async () => {
      const uri = new URL(req.url ?? '/', 'http://site').pathname;
      const headers = { ...SITE_HEADERS[site], 'cache-control': cacheControl(uri) };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { ...headers, allow: 'GET, HEAD' }).end();
        return;
      }
      const found = (await send(uri)) ?? (await send('/404'));
      const status = found && !found.file.endsWith(`${path.sep}404.html`) ? 200 : 404;
      if (!found) {
        res.writeHead(404, headers).end();
        return;
      }
      const type = TYPES[path.extname(found.file)] ?? 'application/octet-stream';
      res.writeHead(status, {
        ...headers,
        'content-type': type,
        'content-length': found.body.length,
      });
      res.end(req.method === 'HEAD' ? undefined : found.body);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
}
