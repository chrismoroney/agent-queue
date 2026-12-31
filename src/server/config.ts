import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROVIDER_IDS, type ProviderId } from '../shared/types.ts';

/**
 * Reads which providers this computer may use, or null if there is no limit. Some work must
 * never reach another provider, so any mistake in the file is an error and never ignored.
 */
export function readProviderLimit(dataDir: string): ProviderId[] | null {
  const file = join(dataDir, 'config.json');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Cannot read ${file}: ${(error as Error).message}`);
  }
  const fail = (why: string) => new Error(`${why} in ${file}. It should look like {"providers": ["codex"]}. `
    + 'Agent Queue will not start until this is fixed, so that it never uses a provider it should not.');
  let config: unknown;
  try { config = JSON.parse(text); } catch { throw fail('There is a mistake'); }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw fail('There is a mistake');
  const unknown = Object.keys(config).find((key) => key !== 'providers');
  if (unknown !== undefined) throw fail(`"${unknown}" is not a setting`);
  const { providers } = config as { providers?: unknown };
  if (!Array.isArray(providers) || !providers.length) throw fail('"providers" must list at least one provider');
  const wrong = providers.find((p) => !PROVIDER_IDS.includes(p));
  if (wrong !== undefined) throw fail(`${JSON.stringify(wrong)} is not one of ${PROVIDER_IDS.join(', ')}`);
  return [...new Set(providers as ProviderId[])];
}
