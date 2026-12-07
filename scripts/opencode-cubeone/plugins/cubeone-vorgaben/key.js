import { execFileSync } from 'node:child_process';
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { isAbsolute, join } from 'node:path';

const LIMIT = 4096;
const ROUTER_KEY_HIVE = 'HKLM\\SOFTWARE\\cubeone\\OpenCode';
const ROUTER_KEY_VALUE = 'ModelRouterKey';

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
 * Parse one value out of the plain-text output of `reg.exe query`. Shared shape with the same
 * helper in cubeone-stt, kept local here because the two plugins do not share a module today.
 *
 * @param {string} output - stdout of `reg.exe query <hive> /v <name>`.
 * @param {string} name - Registry value name to extract.
 * @returns {string} The trimmed value, or an empty string when it was not found.
 * @author Marvin Fenßel
 * @created 07.12.2026
 * @changelog 07.12.2026 - Initial implementation.
 */
export function parseRegistryValue(output, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s+REG_(?:EXPAND_)?SZ\\s+(\\S+)`).exec(String(output ?? ''));
  return match?.[1]?.trim() ?? '';
}

const readRouterKeyFromRegistry = () => {
  if (platform() !== 'win32') return undefined;
  try {
    const output = execFileSync('reg.exe', ['query', ROUTER_KEY_HIVE, '/v', ROUTER_KEY_VALUE, '/reg:64'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseRegistryValue(output, ROUTER_KEY_VALUE) || undefined;
  } catch {
    return undefined;
  }
};

/**
 * Resolve the router key from the environment, then the registry, then the key file of the
 * user. The registry value lives in the same key as the OpenRouter key, HKLM\SOFTWARE\cubeone\OpenCode,
 * under ModelRouterKey, and is only read on Windows. The key file lives next to the OpenRouter key
 * file and is only read when neither the variable nor the registry value is set. The home directory
 * is tried first, because a service started by the desktop app has no per-person XDG_CONFIG_HOME.
 *
 * @param {Object} [options] - Optional environment and home directory boundaries.
 * @returns {string|undefined} The key, or undefined when none is configured.
 * @author Marvin Fenßel
 * @created 05.12.2026
 * @changelog 05.12.2026 - Initial implementation.
 * @changelog 07.12.2026 - Also read ModelRouterKey from HKLM\\SOFTWARE\\cubeone\\OpenCode on Windows.
 */
export function resolveRouterKey({ environment = process.env, home = homedir, registry = readRouterKeyFromRegistry } = {}) {
  if (environment.MODEL_ROUTER_KEY) return environment.MODEL_ROUTER_KEY;
  const fromRegistry = registry();
  if (fromRegistry) return fromRegistry;
  const roots = [join(home(), '.config')];
  const config = environment.XDG_CONFIG_HOME;
  if (config && isAbsolute(config)) roots.push(config);
  for (const root of roots) {
    const key = readKeyFile(join(root, 'opencode', 'router.key'));
    if (key) return key;
  }
  return undefined;
}
