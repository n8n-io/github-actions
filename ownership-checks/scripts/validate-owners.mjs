import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseOwners, validateOwners } from './owners.mjs';

/**
 * @param {{ root: string, ownersFile?: string }} options
 * @returns {string[]} Errors; empty when OWNERS is valid.
 */
export function runValidateOwners({ root, ownersFile = 'OWNERS' }) {
  let entries;
  try {
    entries = parseOwners(readFileSync(resolve(root, ownersFile), 'utf8'));
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  return validateOwners(entries, pattern => {
    const stats = statSync(resolve(root, pattern), { throwIfNoEntry: false });
    return !stats ? null : stats.isDirectory() ? 'directory' : 'file';
  });
}

/**
 * @param {{ core: typeof import('@actions/core') }} params
 * @param {NodeJS.ProcessEnv} [env]
 */
export default function validate({ core }, env = process.env) {
  const ownersFile = env.OWNERS_FILE || 'OWNERS';
  const errors = runValidateOwners({ root: env.ROOT || '.', ownersFile });
  for (const error of errors) core.error(`${ownersFile} is invalid: ${error}`);
  if (errors.length) core.setFailed(`${ownersFile} has ${errors.length} error${errors.length === 1 ? '' : 's'}`);
  else core.info(`${ownersFile} is valid.`);
}
