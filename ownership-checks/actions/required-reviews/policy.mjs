export { fetchTeamAliases, isUserHandle, missingApprovals, ownerName, resolveRequiredTeams } from '../../scripts/owners.mjs';

// An approval with `!required` in its body covers only files with a `required` or `involved` owner.
const requiredOnlyMarker = /(?<![\w-])!required(?![\w-])/i;

/** @returns {{ login: string, requiredOnly: boolean }[]} */
export function collectApprovers(reviews) {
  const latest = new Map();
  for (const review of reviews.toSorted((left, right) => new Date(left.submitted_at ?? 0) - new Date(right.submitted_at ?? 0))) {
    if (review.user?.login && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) {
      latest.set(review.user.login.toLowerCase(), review);
    }
  }
  return [...latest]
    .filter(([, review]) => review.state === 'APPROVED')
    .map(([login, review]) => ({ login, requiredOnly: requiredOnlyMarker.test(review.body ?? '') }));
}

function globToRegExp(pattern) {
  let regex = '';
  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        regex += '(?:.+/)?';
        i += 3;
      } else {
        regex += '.*';
        i += 2;
      }
    } else if (ch === '*') {
      regex += '[^/]*';
      i++;
    } else if (ch === '?') {
      regex += '[^/]';
      i++;
    } else if (ch === '[') {
      let j = i + 1;
      const negated = pattern[j] === '!' || pattern[j] === '^';
      if (negated) j++;
      if (pattern[j] === ']') j++;
      while (j < pattern.length && pattern[j] !== ']') j++;
      if (j >= pattern.length) {
        regex += '\\[';
        i++;
      } else {
        const body = pattern.slice(i + 1 + (negated ? 1 : 0), j).replace(/[\\\]]/g, '\\$&');
        regex += `(?!\\/)[${negated ? '^' : ''}${body}]`;
        i = j + 1;
      }
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i++;
    }
  }
  try {
    return new RegExp(`^${regex}$`);
  } catch {
    throw new Error(`Invalid .autoapproveignore pattern: ${pattern}`);
  }
}

function compileAutoapproveIgnoreLine(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const negated = trimmed.startsWith('!');
  let pattern = (negated ? trimmed.slice(1) : trimmed).trim();
  if (!pattern) return null;
  if (pattern === '.' || pattern.startsWith('./')) {
    throw new Error(`Unsupported .autoapproveignore pattern: ${trimmed}`);
  }
  const anchored = pattern.startsWith('/');
  if (anchored) pattern = pattern.slice(1);
  const directoryOnly = pattern.endsWith('/');
  if (directoryOnly) pattern = pattern.slice(0, -1);
  if (!pattern) return null;
  const hasSlash = pattern.includes('/');
  const source = !anchored && !hasSlash ? `**/${pattern}` : pattern;
  const exact = globToRegExp(source);
  const prefix = globToRegExp(`${source}/**`);
  return {
    negated,
    test: path => (directoryOnly ? prefix.test(path) : exact.test(path) || prefix.test(path)),
  };
}

export function parseAutoapproveIgnore(content) {
  return content.split(/\r?\n/).map(compileAutoapproveIgnoreLine).filter(Boolean);
}

export function matchesAutoapproveIgnore(files, content) {
  const rules = typeof content === 'string' ? parseAutoapproveIgnore(content) : content;
  if (!rules.length) return false;
  const paths = new Set(files.flatMap(file => file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]));
  for (const path of paths) {
    let ignored = false;
    for (const rule of rules) {
      if (rule.test(path)) ignored = !rule.negated;
    }
    if (ignored) return true;
  }
  return false;
}
