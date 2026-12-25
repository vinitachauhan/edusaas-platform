import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { injectCsp } from './csp';

/** Adds the script policy to every exported page under `root`; returns how many. */
export async function injectCspInto(root: string): Promise<number> {
  let pages = 0;
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
    const file = path.join(entry.parentPath, entry.name);
    await writeFile(file, injectCsp(await readFile(file, 'utf8'), path.relative(root, file)));
    pages++;
  }
  return pages;
}
