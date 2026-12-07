// Based on the independently developed cubeone-router principal resolver.
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PRINCIPAL = /^[A-Za-z0-9][A-Za-z0-9_-]{21,79}$(?![\s\S])/;
const LIMIT = 65536;
const fail = () => { throw new Error('Router principal unavailable'); };

/**
 * Extract a single literal principal from a deliberately limited SSH config subset.
 *
 * @param {string} text - SSH configuration content.
 * @returns {string} The principal value.
 * @author Marvin Fenßel
 * @created 04.12.2026
 * @changelog 04.12.2026 - Initial implementation.
 */
export function parsePrincipal(text) {
  if (typeof text !== 'string' || text.includes('\0')) fail();
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) continue;
    if (/^(include|match)(?:\s|=|$)/i.test(clean)) fail();
    if (!/CUBEONE_PRINCIPAL/i.test(clean)) continue;
    const entry = /^setenv\s+(.+)$/i.exec(clean);
    const assignment = entry && /^CUBEONE_PRINCIPAL=([A-Za-z0-9_-]+)\s*(?:#.*)?$/.exec(entry[1]);
    if (!assignment || !PRINCIPAL.test(assignment[1])) fail();
    found.push(assignment[1]);
  }
  if (found.length !== 1) fail();
  return found[0];
}

/**
 * Resolve the process principal lazily, falling back to a bounded regular SSH config file.
 *
 * @param {Object} [options] - Optional environment and home directory boundaries.
 * @returns {Promise<string>} The principal value.
 * @author Marvin Fenßel
 * @created 04.12.2026
 * @changelog 04.12.2026 - Initial implementation.
 */
export async function resolvePrincipal({ environment = process.env, home = homedir } = {}) {
  if (environment.CUBEONE_PRINCIPAL !== undefined) {
    if (typeof environment.CUBEONE_PRINCIPAL !== 'string' || !PRINCIPAL.test(environment.CUBEONE_PRINCIPAL)) fail();
    return environment.CUBEONE_PRINCIPAL;
  }
  let file;
  try {
    const path = join(home(), '.ssh', 'config');
    const before = await lstat(path);
    if (!before.isFile() || before.size > LIMIT) fail();
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > LIMIT) fail();
    const buffer = Buffer.alloc(LIMIT + 1);
    let size = 0;
    while (size <= LIMIT) {
      const result = await file.read(buffer, size, buffer.length - size, size);
      if (!result.bytesRead) break;
      size += result.bytesRead;
    }
    if (size > LIMIT) fail();
    return parsePrincipal(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
  } catch {
    fail();
  } finally {
    if (file) await file.close().catch(() => {});
  }
}
