import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const LIMIT = 4096;

const readKeyFile = (path) => {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > LIMIT) return undefined;
    const buffer = Buffer.alloc(stat.size);
    const size = readSync(descriptor, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, size).toString('utf8').trim() || undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
};

/**
 * Resolve the router key from the environment, falling back to the key file of the user.
 * The file lives next to the OpenRouter key and is only read when the variable is unset.
 * The home directory is tried first, because a service started by the desktop app has no
 * per-person XDG_CONFIG_HOME.
 *
 * @param {Object} [options] - Optional environment and home directory boundaries.
 * @returns {string|undefined} The key, or undefined when none is configured.
 * @author Marvin Fenßel
 * @created 05.12.2026
 * @changelog 05.12.2026 - Initial implementation.
 */
export function resolveRouterKey({ environment = process.env, home = homedir } = {}) {
  if (environment.MODEL_ROUTER_KEY) return environment.MODEL_ROUTER_KEY;
  const roots = [join(home(), '.config')];
  const config = environment.XDG_CONFIG_HOME;
  if (config && isAbsolute(config)) roots.push(config);
  for (const root of roots) {
    const key = readKeyFile(join(root, 'opencode', 'router.key'));
    if (key) return key;
  }
  return undefined;
}
