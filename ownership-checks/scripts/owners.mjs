import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const testFile = /(?:^|\/)(?:[^/]*\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)|[^/]*\.snap)$|(?:^|\/)(?:test|tests|__tests__|__snapshots__|fixtures|__mocks__)\/|^packages\/quality\/(?:policy|testing|environments|efficiency\/microbenchmarks)\//;

const handlePattern = /^@[\w.-]+\/[\w.-]+$/;
const userPattern = /^@(?=[a-z\d-]{1,39}$)[a-z\d]+(?:-[a-z\d]+)*$/i;

/** @param {string} handle */
export const isUserHandle = handle => !handle.includes('/');

/** @typedef {{ filename: string, previous_filename?: string }} ChangedFile */
// `teams` holds team handles (`@org/team`) and user handles (`@login`, written `user:@login` in OWNERS).
/** @typedef {{ teams: string[], approvals: number, involved: number, files: string[] }} ReviewRule */
// `groups` are the owner groups after alias expansion; each group is one review rule.
/** @typedef {{ pattern: string, owner: string, groups: string[][], review?: 'required' | 'involved', count: number, line: number }} OwnersEntry */
// Alias handle to `or` groups of team handles; every group must approve.
/** @typedef {Map<string, string[][]>} TeamAliases */

/** @param {string} content */
function lines(content) {
  return content.split('\n').flatMap((raw, index) => {
    const comment = raw.search(/(^|\s)#/);
    const line = (comment < 0 ? raw : raw.slice(0, comment)).trim();
    return line ? [{ fields: line.split(/\s+/), number: index + 1 }] : [];
  });
}

/** @param {string} content @returns {TeamAliases} */
export function parseTeamAliases(content) {
  /** @type {TeamAliases} */
  const aliases = new Map();
  const parsed = lines(content).map(({ fields: [alias = '', mode, ...targets], number }) => {
    const invalid = (/** @type {string} */ reason) => new Error(`Invalid team alias on line ${number}: ${reason}`);
    if (!handlePattern.test(alias)) throw invalid(`"${alias}" is not an @org/name handle`);
    if (mode !== 'or' && mode !== 'and') throw invalid(`the mode must be "or" or "and", not "${mode ?? ''}"`);
    if (!targets.length) throw invalid('no team handles follow the mode');
    const org = alias.toLowerCase().split('/')[0];
    const handles = targets.map(target => target.toLowerCase());
    for (const [index, handle] of handles.entries()) {
      if (!handlePattern.test(handle)) throw invalid(`"${targets[index]}" is not an @org/team handle`);
      if (handle.split('/')[0] !== org) throw invalid(`"${targets[index]}" is not in ${org}`);
      if (handles.indexOf(handle) !== index) throw invalid(`"${targets[index]}" occurs more than once`);
    }
    return { alias: alias.toLowerCase(), groups: mode === 'or' ? [handles.toSorted()] : handles.map(handle => [handle]), number };
  });
  for (const { alias, groups, number } of parsed) {
    if (aliases.has(alias)) throw new Error(`Duplicate team alias on line ${number}`);
    aliases.set(alias, groups);
  }
  for (const { groups, number } of parsed) {
    if (groups.flat().some(handle => aliases.has(handle))) throw new Error(`Team alias on line ${number} targets an alias`);
  }
  return aliases;
}

const moduleSource = readFileSync(new URL(import.meta.url));

// Read at run time, so an alias change applies when it merges, with no release.
export const teamAliasesUrl = 'https://raw.githubusercontent.com/n8n-io/github-actions/main/ownership-checks/TEAM_ALIASES';

/**
 * `rulesVersion` changes with this module or the aliases; use it in keys of cached OWNERS results.
 * @param {string} content
 * @returns {{ aliases: TeamAliases, rulesVersion: string }}
 */
export function loadTeamAliases(content) {
  const rulesVersion = createHash('sha256').update(moduleSource).update(content).digest('hex').slice(0, 16);
  return { aliases: parseTeamAliases(content), rulesVersion };
}

// Waits before the second and the third read. A 429 or a 5xx from a shared runner IP is often brief.
const teamAliasesRetryDelaysMs = [1_000, 3_000];

/**
 * The text of `TEAM_ALIASES` on main. Reads again after a 429, a 5xx, a timeout or a network error.
 * @param {{ fetcher?: typeof fetch, wait?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<string>}
 */
export async function fetchTeamAliasesContent({ fetcher = fetch, wait = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
  for (let attempt = 0; ; attempt++) {
    /** @type {string} */
    let reason;
    // A thrown error is a timeout or a network error, also while the body is read.
    let retry = true;
    try {
      const response = await fetcher(teamAliasesUrl, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
      if (response.ok) return await response.text();
      reason = `HTTP ${response.status}`;
      retry = response.status === 429 || response.status >= 500;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    if (!retry || attempt >= teamAliasesRetryDelaysMs.length) throw new Error(`Could not read TEAM_ALIASES: ${reason}`);
    await wait(teamAliasesRetryDelaysMs[attempt]);
  }
}

/** @param {{ fetcher?: typeof fetch, wait?: (ms: number) => Promise<void> }} [options] */
export async function fetchTeamAliases(options) {
  return loadTeamAliases(await fetchTeamAliasesContent(options));
}

/** @param {string} path */
export const isTestFile = path => testFile.test(path);

// Team slug for a team handle, `@login` for a user handle.
/** @param {string} handle */
export const ownerName = handle => isUserHandle(handle) ? handle : handle.split('/')[1];

/**
 * @param {ReviewRule} rule
 * @param {number} approvals Approvals from owners other than the author.
 * @param {boolean} authorIsMember
 */
export function missingApprovals(rule, approvals, authorIsMember) {
  return Math.max(0, rule.approvals - approvals, rule.involved - (authorIsMember ? 1 : 0) - approvals);
}

/** @param {string} content @param {TeamAliases} [aliases] From `fetchTeamAliases`. Without them, an alias is read as a team. @returns {OwnersEntry[]} */
export function parseOwners(content, aliases = new Map()) {
  return lines(content).map(({ fields: [pattern, owner = '', option, ...extra], number }) => {
    const review = /^(required|involved)(?:\((\d+)\))?$/.exec(option ?? '');
    const count = Number(review?.[2] ?? 1);
    const user = owner.startsWith('user:');
    const team = user ? owner.slice('user:'.length) : owner;
    if (!(user ? userPattern : handlePattern).test(team) || extra.length || (option && !review) || count < 1 || count > 5) {
      throw new Error(`Invalid OWNERS rule on line ${number}`);
    }
    if (user && count > 1) throw new Error(`Invalid OWNERS rule on line ${number}: a user owner takes a count of 1`);
    // A segment such as `.`, `..` or an empty one never matches a path that GitHub reports.
    const segments = (pattern.endsWith('/') ? pattern.slice(0, -1) : pattern).split('/');
    if (pattern !== '*' && (/[*?[\\]/.test(pattern) || segments.some(segment => ['', '.', '..'].includes(segment)))) {
      throw new Error(`Unsupported OWNERS pattern on line ${number}`);
    }
    const handle = team.toLowerCase();
    const kind = /** @type {'required' | 'involved' | undefined} */ (review?.[1]);
    const groups = (aliases.get(handle) ?? [[handle]]).map(group => [...group]);
    return { pattern, owner: handle, groups, review: kind, count, line: number };
  });
}

/**
 * Finds duplicate patterns and patterns that do not match the repository.
 * @param {OwnersEntry[]} entries
 * @param {(pattern: string) => 'file' | 'directory' | null} pathKind
 * @returns {string[]}
 */
export function validateOwners(entries, pathKind) {
  /** @type {string[]} */
  const errors = [];
  /** @type {Map<string, number>} */
  const seen = new Map();
  for (const { pattern, line } of entries) {
    const first = seen.get(pattern);
    if (first === undefined) seen.set(pattern, line);
    else errors.push(`duplicate pattern "${pattern}" (lines ${first} and ${line})`);
    if (pattern === '*') continue;
    const kind = pathKind(pattern);
    const expected = pattern.endsWith('/') ? 'directory' : 'file';
    if (!kind) errors.push(`pattern "${pattern}" (line ${line}) does not exist in the repository`);
    else if (kind !== expected) {
      errors.push(kind === 'directory'
        ? `pattern "${pattern}" (line ${line}) is a directory; add a trailing "/"`
        : `pattern "${pattern}" (line ${line}) is a file; remove the trailing "/"`);
    }
  }
  return errors;
}

/**
 * `rules` holds only the required and involved rules of non-test paths, in each mode.
 * `otherPaths` holds the paths that no rule in `rules` covers.
 * @param {ChangedFile[]} files
 * @param {string | OwnersEntry[]} owners OWNERS content or parsed entries.
 * @param {{ requiredOnly?: boolean, aliases?: TeamAliases }} [options] `aliases` applies only to OWNERS content.
 */
export function resolveOwnership(files, owners, { requiredOnly = false, aliases } = {}) {
  if (typeof owners !== 'string' && aliases) throw new Error('Parse OWNERS with the aliases, not resolve it');
  const entries = (typeof owners === 'string' ? parseOwners(owners, aliases) : owners).toReversed();
  /** @type {Record<string, string[]>} */
  const teams = {};
  /** @type {Record<string, string[]>} */
  const owned = {};
  /** @type {Record<string, ReviewRule>} */
  const rules = {};
  /** @type {string[]} */
  const otherPaths = [];
  if (files.some(file => typeof file?.filename !== 'string' || !file.filename ||
    (file.previous_filename !== undefined && typeof file.previous_filename !== 'string'))) {
    throw new Error('GitHub did not return valid changed paths');
  }
  const paths = new Set(files.flatMap(file => file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]));
  for (const path of [...paths].sort()) {
    const test = testFile.test(path);
    const entry = entries.find(({ pattern }) => pattern === '*' || (pattern.endsWith('/') ? path.startsWith(pattern) : path === pattern));
    if (test || !entry?.review) otherPaths.push(path);
    if (requiredOnly && test) continue;
    if (!entry || (requiredOnly && !entry.review)) continue;
    (owned[entry.owner] ??= []).push(path);
    for (const group of entry.groups) {
      for (const team of group) (teams[team] ??= []).push(path);
      if (!entry.review || test) continue;
      const rule = rules[group.join(' ')] ??= { teams: [...group], approvals: 0, involved: 0, files: [] };
      rule.files.push(path);
      const key = entry.review === 'required' ? 'approvals' : 'involved';
      rule[key] = Math.max(rule[key], entry.count);
    }
  }
  return { teams, owners: owned, rules, otherPaths };
}

/** @param {ChangedFile[]} files @param {string | OwnersEntry[]} owners @param {TeamAliases} [aliases] */
export function resolveRequiredTeams(files, owners, aliases) {
  return resolveOwnership(files, owners, { requiredOnly: true, aliases });
}

/** @param {ChangedFile[]} files @param {string | OwnersEntry[]} owners @param {boolean} requiredOnly @param {TeamAliases} [aliases] */
export function resolveOwnerHandles(files, owners, requiredOnly, aliases) {
  return Object.keys(resolveOwnership(files, owners, { requiredOnly, aliases }).teams);
}
