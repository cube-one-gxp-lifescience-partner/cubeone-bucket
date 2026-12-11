/**
 * One-shot warn helper.
 * Logs a sanitized, one-time warning per reason code.
 *
 * Reason codes: credentials | principal | download | validation | storage | invalidated
 * The helper never logs secrets or subjects. Any "subject" or "secret" properties
 * in the details object are ignored.
 *
 * Usage:
 *   const warn = createWarn();
 *   warn('credentials', { msg: 'failed to load from env' });
 *
 * Note: This module intentionally avoids logging any sensitive fields.
 *
 * @author Auto
 */

const ALLOWED_REASONS = new Set([
  'credentials',
  'principal',
  'download',
  'validation',
  'storage',
  'invalidated',
  'match',
  'directory',
]);

/**
 * Create a one-shot warn function. It records which reasons were already logged
 * and prints each reason at most once. It never prints provided subjects or secrets.
 *
 * @returns {(reason: string, details?: Object) => void}
 */
export function createWarn() {
  const seen = new Set();

  return function warn(reason, details) {
    try {
      if (!ALLOWED_REASONS.has(reason)) {
        // Unknown reasons are ignored to avoid accidental leakage
        return;
      }
      if (seen.has(reason)) {
        return;
      }
      seen.add(reason);

      // Prepare a sanitized message. Only include a benign message fragment.
      let extra = '';
      if (details && typeof details === 'object') {
        // Copy only non-sensitive keys and avoid any field named subject or secret
        const safe = {};
        for (const [k, v] of Object.entries(details)) {
          if (k === 'subject' || k === 'secret' || k === 'token' || k === 'password') {
            // skip sensitive fields
            continue;
          }
          // Only include primitive values (string/number/boolean) to avoid leaking objects
          if (
            v === null ||
            v === undefined ||
            typeof v === 'string' ||
            typeof v === 'number' ||
            typeof v === 'boolean'
          ) {
            safe[k] = v;
          }
        }
        const entries = Object.entries(safe);
        if (entries.length > 0) {
          extra = ' ' + entries.map(([k, v]) => `${k}=${String(v)}`).join(' ');
        }
      }

      // Standardized, non-sensitive log line
      // Do not include subject/principal identifiers or secrets
      // eslint-disable-next-line no-console
      console.warn(`Router-Vorgaben Warnung: ${reason}.${extra}`);
    } catch (err) {
      // Never throw from a logging helper; swallow errors but report to console.error
      // eslint-disable-next-line no-console
      console.error('Failed to emit Router-Vorgaben warning:', err);
    }
  };
}
