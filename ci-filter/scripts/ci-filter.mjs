import { execSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

/**
 * @typedef {{
 *   on?: string[],
 *   forks?: boolean,
 *   drafts?: boolean,
 *   repo?: string,
 * }} PolicyDefaults
 *
 * @typedef {{
 *   on: string[],
 *   forks: boolean,
 *   drafts: boolean,
 *   repo?: string,
 *   forceLabels: string[],
 *   anyOf: string[],
 *   paths: string[],
 * }} PolicyFilterRule
 *
 * @typedef {{
 *   defaults: PolicyDefaults,
 *   groups: Map<string, string[]>,
 *   filters: Map<string, PolicyFilterRule>,
 *   evaluationOrder: string[],
 * }} PolicyConfig
 *
 * @typedef {{
 *   eventName?: string,
 *   repository?: string,
 *   isFork?: boolean,
 *   isDraft?: boolean,
 *   labels?: string[],
 * }} PolicyContext
 *
 * @typedef {boolean | null | string | string[]} PolicyScalarOrList
 *
 * @typedef {{
 *   defaults?: Record<string, PolicyScalarOrList>,
 *   groups?: Record<string, string[]>,
 *   filters?: Record<string, Record<string, PolicyScalarOrList>>,
 * }} RawPolicyDoc
 */

// --- Glob matching (dotfile-safe) ---

/**
 * Match a file path against a glob pattern.
 * Unlike path.matchesGlob / standard POSIX globs, `**` matches dotfiles.
 *
 * @param {string} filePath
 * @param {string} pattern
 * @returns {boolean}
 */
export function matchGlob(filePath, pattern) {
	let regex = '';
	let i = 0;
	while (i < pattern.length) {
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
		} else {
			regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
			i++;
		}
	}
	return new RegExp(`^${regex}$`).test(filePath);
}

// --- Filter DSL parser ---

/**
 * Parse filter definitions from the input DSL.
 *
 * Supports two formats:
 *   Single-line:  `name: pattern1 pattern2`
 *   Multi-line:   `name:` followed by indented patterns (one per line)
 *
 * Lines starting with # and blank lines are ignored.
 *
 * @param {string} input
 * @returns {Map<string, string[]>}
 */
export function parseFilters(input) {
	/** @type {Map<string, string[]>} */
	const filters = new Map();
	const lines = input.split('\n');
	/** @type {string | null} */
	let currentFilter = null;

	for (const rawLine of lines) {
		const line = rawLine.trim();

		if (!line || line.startsWith('#')) continue;

		const headerMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)?$/);
		if (headerMatch) {
			const name = headerMatch[1];
			const rest = (headerMatch[2] || '').trim();
			/** @type {string[]} */
			const patterns = [];
			currentFilter = name;
			filters.set(name, patterns);

			if (rest) {
				patterns.push(...rest.split(/\s+/));
				currentFilter = null;
			}
			continue;
		}

		if (currentFilter && rawLine.match(/^\s/)) {
			const patterns = filters.get(currentFilter);
			const pattern = line.startsWith('- ') ? line.slice(2).trim() : line;
			if (patterns && pattern) patterns.push(pattern);
			continue;
		}

		throw new Error(`Malformed filter input at: "${rawLine}"`);
	}

	for (const [name, patterns] of filters) {
		if (patterns.length === 0) {
			throw new Error(`Filter "${name}" has no patterns`);
		}
	}

	return filters;
}

// --- Declarative policy YAML parser & evaluator ---

const VALID_TOP_KEYS = new Set(['defaults', 'groups', 'filters']);
const VALID_DEFAULT_KEYS = new Set(['on', 'forks', 'drafts', 'repo']);
const VALID_FILTER_KEYS = new Set([
	'on',
	'forks',
	'drafts',
	'repo',
	'force_label',
	'any_of',
	'paths',
]);
const VALID_EVENTS = new Set([
	'pull_request',
	'pull_request_review',
	'merge_group',
	'push',
	'workflow_dispatch',
	'schedule',
	'issue_comment',
	'workflow_call',
	'workflow_run',
]);

/**
 * @param {string} text
 * @returns {string}
 */
function stripInlineComment(text) {
	/** @type {string | null} */
	let quote = null;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			if (ch === '\\' && quote === '"') {
				i++;
				continue;
			}
			if (ch === quote) quote = null;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
			return text.slice(0, i).trimEnd();
		}
	}
	return text.trimEnd();
}

/**
 * @param {string} raw
 * @returns {string}
 */
function unquoteScalar(raw) {
	const trimmed = raw.trim();
	if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
		return trimmed.slice(1, -1).replaceAll("''", "'");
	}
	if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
		return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1');
	}
	return trimmed;
}

/**
 * @param {string} inner
 * @returns {string[]}
 */
function splitInlineList(inner) {
	const items = [];
	let current = '';
	/** @type {string | null} */
	let quote = null;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (quote) {
			if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
				current += ch + inner[++i];
				continue;
			}
			if (ch === quote) quote = null;
			current += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
		} else if (ch === ',') {
			items.push(current);
			current = '';
		} else {
			current += ch;
		}
	}
	if (quote) {
		throw new Error(`Unterminated quoted string in inline list: "${inner}"`);
	}
	items.push(current);
	// Allow trailing comma (valid YAML flow sequence), reject empty middle items
	if (items.length > 0 && items[items.length - 1].trim() === '') {
		items.pop();
	}
	return items.map((item) => {
		const trimmed = item.trim();
		if (!trimmed) throw new Error(`Empty item in inline list: "[${inner}]"`);
		return unquoteScalar(trimmed);
	});
}

/**
 * @param {string} raw
 * @param {string} context
 * @returns {PolicyScalarOrList}
 */
function parseScalarOrInlineList(raw, context) {
	const value = raw.trim();
	if (value === 'true') return true;
	if (value === 'false') return false;
	if (value === 'null' || value === '~') return null;
	if (value.startsWith('[')) {
		if (!value.endsWith(']')) {
			throw new Error(`Unterminated inline list in ${context}: "${value}"`);
		}
		const inner = value.slice(1, -1).trim();
		if (!inner) return [];
		return splitInlineList(inner);
	}
	return unquoteScalar(value);
}

/**
 * Parse a restricted, strictly validated policy YAML document:
 *   defaults: { on, forks, drafts, repo }
 *   groups:   { <name>: [glob, ...] }
 *   filters:  { <name>: { on, forks, drafts, repo, force_label, any_of, paths } }
 *
 * @param {string} input
 * @returns {RawPolicyDoc}
 */
export function parseSimplePolicyYaml(input) {
	/** @type {RawPolicyDoc} */
	const doc = {};
	const lines = input.split('\n');

	/** @type {'defaults' | 'groups' | 'filters' | null} */
	let section = null;
	/** @type {string | null} */
	let entryName = null;
	let entryIndent = -1;
	/** @type {string | null} */
	let fieldName = null;
	let fieldIndent = -1;
	let expectsBlockList = false;

	for (let idx = 0; idx < lines.length; idx++) {
		const cleaned = stripInlineComment(lines[idx]);
		if (!cleaned.trim()) continue;

		const indent = cleaned.length - cleaned.trimStart().length;
		const trimmed = cleaned.trim();

		// Top-level section (indent 0)
		if (indent === 0) {
			const match = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
			if (!match) throw new Error(`Line ${idx + 1}: malformed top-level entry "${trimmed}"`);
			const [, key, rest] = match;
			if (!VALID_TOP_KEYS.has(key)) {
				throw new Error(`Line ${idx + 1}: unknown top-level key "${key}"`);
			}
			if (rest) throw new Error(`Line ${idx + 1}: "${key}" must be a block mapping`);
			const sectionKey = /** @type {'defaults' | 'groups' | 'filters'} */ (key);
			if (doc[sectionKey]) throw new Error(`Line ${idx + 1}: duplicate top-level key "${key}"`);
			doc[sectionKey] = {};
			section = sectionKey;
			entryName = null;
			entryIndent = -1;
			fieldName = null;
			fieldIndent = -1;
			expectsBlockList = false;
			continue;
		}

		if (!section) {
			throw new Error(`Line ${idx + 1}: unexpected indented content before top-level key`);
		}

		if (section === 'defaults') {
			const defaultsSection = /** @type {Record<string, PolicyScalarOrList>} */ (doc.defaults);
			if (expectsBlockList && fieldName && indent >= fieldIndent && trimmed.startsWith('- ')) {
				const list = /** @type {string[]} */ (defaultsSection[fieldName]);
				list.push(unquoteScalar(trimmed.slice(2)));
				continue;
			}
			if (entryIndent === -1) entryIndent = indent;
			if (indent !== entryIndent) {
				throw new Error(`Line ${idx + 1}: inconsistent indentation in defaults at "${trimmed}"`);
			}
			const match = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
			if (!match) throw new Error(`Line ${idx + 1}: malformed defaults entry "${trimmed}"`);
			const [, key, rest] = match;
			if (!VALID_DEFAULT_KEYS.has(key)) {
				throw new Error(`Line ${idx + 1}: unknown defaults key "${key}"`);
			}
			if (Object.hasOwn(defaultsSection, key)) {
				throw new Error(`Line ${idx + 1}: duplicate defaults key "${key}"`);
			}
			fieldName = key;
			fieldIndent = indent;
			if (rest) {
				defaultsSection[key] = parseScalarOrInlineList(rest, `defaults.${key}`);
				expectsBlockList = false;
			} else {
				defaultsSection[key] = [];
				expectsBlockList = true;
			}
			continue;
		}

		if (section === 'groups') {
			const groupsSection = /** @type {Record<string, string[]>} */ (doc.groups);
			if (expectsBlockList && entryName && indent >= entryIndent && trimmed.startsWith('- ')) {
				groupsSection[entryName].push(unquoteScalar(trimmed.slice(2)));
				continue;
			}
			if (entryIndent === -1) entryIndent = indent;
			if (indent !== entryIndent) {
				throw new Error(`Line ${idx + 1}: inconsistent indentation in groups at "${trimmed}"`);
			}
			const match = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
			if (!match) throw new Error(`Line ${idx + 1}: malformed groups entry "${trimmed}"`);
			const [, name, rest] = match;
			if (Object.hasOwn(groupsSection, name)) {
				throw new Error(`Line ${idx + 1}: duplicate group "${name}"`);
			}
			entryName = name;
			if (rest) {
				const parsed = parseScalarOrInlineList(rest, `groups.${name}`);
				if (!Array.isArray(parsed)) {
					throw new Error(`Line ${idx + 1}: group "${name}" must be a list of patterns`);
				}
				groupsSection[name] = parsed;
				expectsBlockList = false;
			} else {
				groupsSection[name] = [];
				expectsBlockList = true;
			}
			continue;
		}

		// section === 'filters'
		const filtersSection = /** @type {Record<string, Record<string, PolicyScalarOrList>>} */ (
			doc.filters
		);
		if (
			expectsBlockList &&
			entryName &&
			fieldName &&
			indent >= fieldIndent &&
			trimmed.startsWith('- ')
		) {
			const list = /** @type {string[]} */ (filtersSection[entryName][fieldName]);
			list.push(unquoteScalar(trimmed.slice(2)));
			continue;
		}

		if (entryIndent === -1 || indent === entryIndent) {
			const match = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
			if (!match) throw new Error(`Line ${idx + 1}: malformed filter name "${trimmed}"`);
			const [, name, rest] = match;
			if (rest) throw new Error(`Line ${idx + 1}: filter "${name}" must be a block mapping`);
			if (Object.hasOwn(filtersSection, name)) {
				throw new Error(`Line ${idx + 1}: duplicate filter "${name}"`);
			}
			entryName = name;
			entryIndent = indent;
			fieldName = null;
			fieldIndent = -1;
			expectsBlockList = false;
			filtersSection[name] = {};
			continue;
		}

		if (indent > entryIndent && entryName) {
			const match = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
			if (!match) {
				throw new Error(
					`Line ${idx + 1}: malformed filter field under "${entryName}": "${trimmed}"`,
				);
			}
			const [, key, rest] = match;
			if (!VALID_FILTER_KEYS.has(key)) {
				throw new Error(`Line ${idx + 1}: unknown key "${key}" in filter "${entryName}"`);
			}
			if (Object.hasOwn(filtersSection[entryName], key)) {
				throw new Error(`Line ${idx + 1}: duplicate key "${key}" in filter "${entryName}"`);
			}
			fieldName = key;
			fieldIndent = indent;
			if (rest) {
				filtersSection[entryName][key] = parseScalarOrInlineList(
					rest,
					`filters.${entryName}.${key}`,
				);
				expectsBlockList = false;
			} else {
				filtersSection[entryName][key] = [];
				expectsBlockList = true;
			}
			continue;
		}

		throw new Error(`Line ${idx + 1}: unexpected indentation at "${trimmed}"`);
	}

	return doc;
}

/**
 * @param {PolicyScalarOrList | undefined} value
 * @param {string} context
 * @returns {string[] | undefined}
 */
function normalizeStringList(value, context) {
	if (value === undefined || value === null) return undefined;
	const list = Array.isArray(value) ? value : [value];
	/** @type {string[]} */
	const result = [];
	for (const item of list) {
		if (typeof item !== 'string' || !item) {
			throw new Error(`${context} must contain non-empty strings`);
		}
		result.push(item);
	}
	return result;
}

/**
 * @param {string[] | undefined} events
 * @param {string} context
 * @returns {string[] | undefined}
 */
function validateEvents(events, context) {
	if (!events) return undefined;
	if (events.length === 0) throw new Error(`${context} must list at least one event`);
	for (const ev of events) {
		if (!VALID_EVENTS.has(ev)) {
			throw new Error(`Unknown event "${ev}" in ${context}`);
		}
	}
	return events;
}

/**
 * @param {PolicyScalarOrList | undefined} value
 * @param {string} context
 * @returns {boolean | undefined}
 */
function validateBoolean(value, context) {
	if (value === undefined) return undefined;
	if (typeof value !== 'boolean') {
		throw new Error(`${context} must be a boolean (got ${JSON.stringify(value)})`);
	}
	return value;
}

/**
 * @param {string[]} patterns
 * @param {Map<string, string[]>} groups
 * @param {string} context
 * @param {Set<string>} [stack]
 * @returns {string[]}
 */
function expandPathPatterns(patterns, groups, context, stack = new Set()) {
	/** @type {string[]} */
	const expanded = [];
	for (const pat of patterns) {
		if (pat.startsWith('!@')) {
			throw new Error(
				`Negated group reference "${pat}" is not supported in ${context}; put negations inside the group instead`,
			);
		}
		if (pat.startsWith('@')) {
			const groupName = pat.slice(1);
			const groupPatterns = groups.get(groupName);
			if (!groupPatterns) {
				throw new Error(`Unknown group "${pat}" referenced in ${context}`);
			}
			if (stack.has(groupName)) {
				throw new Error(`Circular group reference "${pat}" in ${context}`);
			}
			const nextStack = new Set(stack);
			nextStack.add(groupName);
			expanded.push(
				...expandPathPatterns(groupPatterns, groups, `groups.${groupName}`, nextStack),
			);
		} else {
			expanded.push(pat);
		}
	}
	return expanded;
}

/**
 * @param {Map<string, PolicyFilterRule>} filters
 * @returns {string[]}
 */
function topoSortFilters(filters) {
	/** @type {Map<string, number>} */
	const state = new Map(); // 0/undefined = unvisited, 1 = visiting, 2 = visited
	/** @type {string[]} */
	const order = [];

	/**
	 * @param {string} name
	 * @param {string[]} trail
	 */
	function visit(name, trail) {
		const s = state.get(name);
		if (s === 2) return;
		if (s === 1) {
			throw new Error(`Circular any_of dependency: ${[...trail, name].join(' -> ')}`);
		}
		state.set(name, 1);
		const filter = /** @type {PolicyFilterRule} */ (filters.get(name));
		for (const dep of filter.anyOf) {
			if (!filters.has(dep)) {
				throw new Error(`Filter "${name}" references unknown filter "${dep}" in any_of`);
			}
			visit(dep, [...trail, name]);
		}
		state.set(name, 2);
		order.push(name);
	}

	for (const name of filters.keys()) {
		visit(name, []);
	}
	return order;
}

/**
 * Parse and strictly validate a declarative policy config.
 * Returns normalized `{ defaults, groups, filters, evaluationOrder }`.
 *
 * @param {string} input
 * @returns {PolicyConfig}
 */
export function parsePolicyConfig(input) {
	const raw = parseSimplePolicyYaml(input);
	if (!raw.filters || Object.keys(raw.filters).length === 0) {
		throw new Error('Policy config must define at least one entry under "filters:"');
	}

	const rawDefaults = raw.defaults ?? {};
	/** @type {PolicyDefaults} */
	const defaults = {
		on: validateEvents(normalizeStringList(rawDefaults.on, 'defaults.on'), 'defaults.on'),
		forks: validateBoolean(rawDefaults.forks, 'defaults.forks'),
		drafts: validateBoolean(rawDefaults.drafts, 'defaults.drafts'),
		repo:
			rawDefaults.repo === undefined || rawDefaults.repo === null || rawDefaults.repo === '*'
				? undefined
				: String(rawDefaults.repo),
	};

	/** @type {Map<string, string[]>} */
	const groups = new Map();
	for (const [name, patterns] of Object.entries(raw.groups ?? {})) {
		const list = normalizeStringList(patterns, `groups.${name}`);
		if (!list || list.length === 0) {
			throw new Error(`Group "${name}" has no patterns`);
		}
		groups.set(name, list);
	}

	/** @type {Map<string, PolicyFilterRule>} */
	const filters = new Map();
	for (const [name, spec] of Object.entries(raw.filters)) {
		const on = validateEvents(
			normalizeStringList(spec.on, `filters.${name}.on`),
			`filters.${name}.on`,
		);
		const forks = validateBoolean(spec.forks, `filters.${name}.forks`);
		const drafts = validateBoolean(spec.drafts, `filters.${name}.drafts`);
		const repo =
			spec.repo === undefined
				? defaults.repo
				: spec.repo === null || spec.repo === '*'
					? undefined
					: String(spec.repo);
		const forceLabels = normalizeStringList(spec.force_label, `filters.${name}.force_label`) ?? [];
		const anyOf = normalizeStringList(spec.any_of, `filters.${name}.any_of`) ?? [];
		const rawPaths = normalizeStringList(spec.paths, `filters.${name}.paths`) ?? [];
		const paths = expandPathPatterns(rawPaths, groups, `filters.${name}.paths`);

		if (paths.length === 0 && anyOf.length === 0) {
			throw new Error(`Filter "${name}" must define "paths" or "any_of"`);
		}

		filters.set(name, {
			on: on ?? defaults.on ?? ['pull_request'],
			forks: forks ?? defaults.forks ?? false,
			drafts: drafts ?? defaults.drafts ?? true,
			repo,
			forceLabels,
			anyOf,
			paths,
		});
	}

	const evaluationOrder = topoSortFilters(filters);
	return { defaults, groups, filters, evaluationOrder };
}

/**
 * Read workflow execution context from GitHub Actions environment variables.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Required<PolicyContext>}
 */
export function readPolicyContext(env = process.env) {
	/** @type {string[]} */
	let labels = [];
	if (env.INPUT_PR_LABELS) {
		try {
			const parsed = JSON.parse(env.INPUT_PR_LABELS);
			if (Array.isArray(parsed)) {
				labels = parsed.filter((l) => typeof l === 'string');
			}
		} catch {
			labels = [];
		}
	}
	return {
		eventName: env.INPUT_EVENT_NAME || env.GITHUB_EVENT_NAME || '',
		repository: env.INPUT_REPOSITORY || env.GITHUB_REPOSITORY || '',
		isFork: env.INPUT_IS_FORK === 'true',
		isDraft: env.INPUT_IS_DRAFT === 'true',
		labels,
	};
}

/**
 * Evaluate a parsed policy config against changed files and workflow context.
 * Returns `{ results, reasons }` where `results` maps filter name -> boolean.
 *
 * @param {PolicyConfig} config
 * @param {string[]} changedFiles
 * @param {PolicyContext} [context]
 * @returns {{ results: Record<string, boolean>, reasons: Record<string, string> }}
 */
export function evaluatePolicy(config, changedFiles, context = {}) {
	const eventName = context.eventName ?? '';
	const repository = context.repository ?? '';
	const isFork = context.isFork === true;
	const isDraft = context.isDraft === true;
	const labelSet = new Set(context.labels ?? []);

	/** @type {Record<string, boolean>} */
	const results = {};
	/** @type {Record<string, string>} */
	const reasons = {};

	for (const name of config.evaluationOrder) {
		const rule = /** @type {PolicyFilterRule} */ (config.filters.get(name));

		if (rule.on && !rule.on.includes(eventName)) {
			results[name] = false;
			reasons[name] = `event=${eventName || '(empty)'} not in [${rule.on.join(', ')}]`;
			continue;
		}
		if (rule.repo && repository !== rule.repo) {
			results[name] = false;
			reasons[name] = `repo=${repository || '(empty)'} != ${rule.repo}`;
			continue;
		}
		if (!rule.forks && isFork) {
			results[name] = false;
			reasons[name] = 'fork blocked';
			continue;
		}

		const matchedLabel = rule.forceLabels.find((label) => labelSet.has(label));
		if (matchedLabel) {
			results[name] = true;
			reasons[name] = `force_label=${matchedLabel}`;
			continue;
		}

		if (!rule.drafts && isDraft) {
			results[name] = false;
			reasons[name] = 'draft skipped';
			continue;
		}

		const matchedDep = rule.anyOf.find((dep) => results[dep] === true);
		if (matchedDep) {
			results[name] = true;
			reasons[name] = `any_of=${matchedDep}`;
			continue;
		}

		if (rule.paths.length > 0 && evaluateFilter(changedFiles, rule.paths)) {
			results[name] = true;
			reasons[name] = 'paths matched';
			continue;
		}

		results[name] = false;
		reasons[name] = 'no match';
	}

	return { results, reasons };
}

// --- Git operations ---

const SAFE_REF = /^[a-zA-Z0-9_./][a-zA-Z0-9_./-]*$/;

/**
 * Ref to diff against the base branch.
 *
 * On pull_request events checkout lands on GitHub's test-merge commit. For a
 * stacked PR its first parent is the parent PR's test merge, which already
 * carries every base-branch commit the stack lacks, so a diff against HEAD
 * reports that drift as changed. The second parent is the PR head itself.
 *
 * @param {string | undefined} [eventName]
 * @returns {string}
 */
export function resolveHeadRef(eventName = process.env.GITHUB_EVENT_NAME) {
	return eventName === 'pull_request' || eventName === 'pull_request_review' ? 'HEAD^2' : 'HEAD';
}

/**
 * @param {string} baseRef
 * @param {string} [headRef]
 * @returns {string[]}
 */
export function getChangedFiles(baseRef, headRef = 'HEAD') {
	if (!SAFE_REF.test(baseRef)) {
		throw new Error(`Unsafe base ref: "${baseRef}"`);
	}
	// Deepen the fetch so the merge base is reachable from this shallow clone.
	// A 2-dot diff (FETCH_HEAD HEAD) reports anything that differs in either
	// direction, so files added to base-branch after the PR diverged show up as
	// "changed" — spuriously triggering path-filtered jobs. The merge base
	// scopes the diff to PR-only changes.
	fetchUntilMergeBase(baseRef, headRef);
	const output = execSync(`git diff --name-only --no-renames --merge-base FETCH_HEAD ${headRef}`, {
		encoding: 'utf-8',
	});
	return output
		.split('\n')
		.map((f) => f.trim())
		.filter(Boolean);
}

// Files newly added (not modified or renamed/moved) in this PR. Same
// merge-base scoping as getChangedFiles; assumes the fetch it performs has
// already run.
/**
 * @param {string} baseRef
 * @param {string} [headRef]
 * @returns {string[]}
 */
export function getAddedFiles(baseRef, headRef = 'HEAD') {
	if (!SAFE_REF.test(baseRef)) {
		throw new Error(`Unsafe base ref: "${baseRef}"`);
	}
	const output = execSync(
		`git diff --name-only --find-renames --diff-filter=A --merge-base FETCH_HEAD ${headRef}`,
		{ encoding: 'utf-8' },
	);
	return output
		.split('\n')
		.map((f) => f.trim())
		.filter(Boolean);
}

/**
 * Fetch the base ref, then deepen only if its merge base with headRef is not
 * reliably reachable from the checkout.
 *
 * A single fixed deepen is not enough for stale PRs whose divergence point is
 * older than the shallow boundary. We fetch with an exponentially growing
 * window (doubling each round) until the merge base resolves, or until the full
 * history has been fetched — at which point no common ancestor means the
 * histories are unrelated.
 *
 * Once the doubled step grows past the repo's history (capped well under
 * git's signed int32 `--deepen` limit), switch to `--unshallow` instead of
 * passing an ever-larger integer that git would reject.
 *
 * @param {string} baseRef
 * @param {string} headRef
 */
function fetchUntilMergeBase(baseRef, headRef) {
	let step = Number(process.env.CI_FILTER_DEEPEN_STEP) || 200;
	const maxDeepen = Number(process.env.CI_FILTER_MAX_DEEPEN) || 20_000;
	// A PR merge checkout already has the base commit as its first parent.
	const hasBaseCommit = headRef === 'HEAD^2' && hasCommit('HEAD^1');
	const depth = isShallow() && !hasBaseCommit ? `--depth=${step} ` : '';
	execSync(`git fetch --no-tags --prune --filter=blob:none ${depth}origin ${baseRef}`, {
		stdio: 'pipe',
	});

	while (!hasReliableMergeBase(headRef)) {
		if (!isShallow()) {
			throw new Error(
				`No merge base between FETCH_HEAD and ${headRef} after fetching the full history of "${baseRef}" (unrelated histories).`,
			);
		}
		deepenFetch(baseRef, step, maxDeepen);
		step *= 2;
	}
}

/**
 * @param {string} ref
 * @returns {boolean}
 */
function hasCommit(ref) {
	try {
		execSync(`git cat-file -e ${ref}^{commit}`, { stdio: 'pipe' });
		return true;
	} catch {
		return false;
	}
}

/**
 * @param {string} baseRef
 * @param {number} step
 * @param {number} maxDeepen
 */
function deepenFetch(baseRef, step, maxDeepen) {
	const flag = step > maxDeepen ? '--unshallow' : `--deepen=${step}`;
	execSync(`git fetch --no-tags --prune --filter=blob:none ${flag} origin ${baseRef}`, {
		stdio: 'pipe',
	});
}

/**
 * @returns {boolean}
 */
function isShallow() {
	return execSync('git rev-parse --is-shallow-repository', { encoding: 'utf-8' }).trim() === 'true';
}

/**
 * True when a merge base exists AND does not sit on the shallow boundary.
 * In a shallow repo `git merge-base` can return a grafted boundary commit whose
 * sub-history is truncated; that result is unreliable, so we must deepen further
 * before trusting it.
 *
 * @param {string} headRef
 * @returns {boolean}
 */
function hasReliableMergeBase(headRef) {
	let base;
	try {
		base = execSync(`git merge-base FETCH_HEAD ${headRef}`, { encoding: 'utf-8' }).trim();
	} catch {
		return false; // no common ancestor reachable yet, or headRef still hidden by the shallow graft
	}
	if (!base) return false;
	return !readShallowBoundaries().has(base);
}

/**
 * @returns {Set<string>}
 */
function readShallowBoundaries() {
	try {
		const shallowPath = execSync('git rev-parse --git-path shallow', {
			encoding: 'utf-8',
		}).trim();
		const content = readFileSync(shallowPath, 'utf-8');
		return new Set(
			content
				.split('\n')
				.map((l) => l.trim())
				.filter(Boolean),
		);
	} catch {
		return new Set(); // no shallow file => complete repo
	}
}

/**
 * Resolve the merge-base SHA between FETCH_HEAD and headRef.
 * Used to give downstream tools (e.g. janitor's AST diff) a stable, PR-only
 * comparison point that doesn't drift when the base branch moves forward.
 *
 * @param {string} [headRef]
 * @returns {string}
 */
export function getMergeBase(headRef = 'HEAD') {
	return execSync(`git merge-base FETCH_HEAD ${headRef}`, { encoding: 'utf-8' }).trim();
}

/**
 * @param {string} command
 * @returns {string[]}
 */
function gitLines(command) {
	return execSync(command, { encoding: 'utf-8' })
		.split('\n')
		.map((f) => f.trim())
		.filter(Boolean);
}

/**
 * @param {string} ancestor
 * @param {string} ref
 * @returns {boolean}
 */
function isAncestor(ancestor, ref) {
	try {
		execSync(`git merge-base --is-ancestor ${ancestor} ${ref}`, { stdio: 'pipe' });
		return true;
	} catch {
		return false;
	}
}

/**
 * Files changed since `lastGreenSha`, a PR commit that already passed CI.
 *
 * Returns `{ reason }` when the delta is not safe to test alone. Then the
 * caller tests the whole PR. Call it after getChangedFiles, which leaves the
 * base branch in FETCH_HEAD.
 *
 * @param {string} lastGreenSha
 * @param {string} [headRef]
 * @returns {{ reason: string } | { changedFiles: string[], addedFiles: string[] }}
 */
export function getIncrementalChanges(lastGreenSha, headRef = 'HEAD') {
	if (!/^[0-9a-f]{40}$/.test(lastGreenSha)) return { reason: 'not a full commit SHA' };
	if (!hasCommit(lastGreenSha)) return { reason: 'commit is not in the checkout' };
	if (!isAncestor(lastGreenSha, headRef)) {
		return { reason: 'commit is not an ancestor of the head' };
	}
	// A merge brings in base-branch changes that the base branch already tested.
	if (gitLines(`git rev-list --merges ${lastGreenSha}..${headRef}`).length > 0) {
		return { reason: 'new commits include a merge' };
	}
	// For example, the PR now targets another branch.
	if (getMergeBase(lastGreenSha) !== getMergeBase(headRef)) {
		return { reason: 'merge base changed' };
	}
	return {
		changedFiles: gitLines(`git diff --name-only --no-renames ${lastGreenSha} ${headRef}`),
		addedFiles: gitLines(
			`git diff --name-only --find-renames --diff-filter=A ${lastGreenSha} ${headRef}`,
		),
	};
}

// --- Filter evaluation ---

/**
 * Evaluate a single filter against changed files using gitignore semantics.
 * Patterns evaluated in order, last match wins. ! prefix excludes.
 * Filter triggers if ANY changed file passes.
 *
 * @param {string[]} changedFiles
 * @param {string[]} patterns
 * @returns {boolean}
 */
export function evaluateFilter(changedFiles, patterns) {
	for (const file of changedFiles) {
		let included = false;
		for (const pattern of patterns) {
			if (pattern.startsWith('!')) {
				if (matchGlob(file, pattern.slice(1))) {
					included = false;
				}
			} else {
				if (matchGlob(file, pattern)) {
					included = true;
				}
			}
		}
		if (included) return true;
	}
	return false;
}

// --- Mode: filter ---

/**
 * @param {string} name
 * @param {string} value
 */
function setOutput(name, value) {
	const outputFile = process.env.GITHUB_OUTPUT;
	if (outputFile) {
		const delimiter = `ghadelimiter_${Date.now()}`;
		appendFileSync(outputFile, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
	}
}

/**
 * Cap the changed-files list before it leaves the action.
 *
 * The list is consumed downstream as a step `env:` value and as a CLI argument
 * (`--files=...`). On a PR that touches thousands of files the joined string
 * blows past the kernel's argv/env size limit, so the runner can't even spawn
 * the step's shell ("Argument list too long" on execve). A change set that
 * large affects essentially every package anyway, so the per-file test scoping
 * is moot: emit an empty list, which every consumer already reads as "no
 * signal → run the full suite / all packages" — the safe, correct fallback.
 *
 * @param {string[]} changedFiles
 * @param {number} [maxCount]
 * @returns {string}
 */
export function formatChangedFilesOutput(
	changedFiles,
	maxCount = Number(process.env.CI_FILTER_MAX_CHANGED_FILES) || 1000,
) {
	if (changedFiles.length > maxCount) {
		console.log(
			`Changed file count (${changedFiles.length}) exceeds CI_FILTER_MAX_CHANGED_FILES (${maxCount}); ` +
				'emitting an empty changed-files output so downstream test scoping falls back to the full suite. ' +
				'This keeps the value small enough to pass through the step environment and CLI args.',
		);
		return '';
	}
	return changedFiles.join('\n');
}

export function runFilter() {
	const filtersInput = process.env.INPUT_FILTERS;
	const configPath = process.env.INPUT_CONFIG;
	const baseRef = process.env.INPUT_BASE_REF;

	if (!filtersInput && !configPath) {
		throw new Error('Either INPUT_FILTERS or INPUT_CONFIG is required in filter mode');
	}
	if (filtersInput && configPath) {
		throw new Error('Specify either INPUT_FILTERS or INPUT_CONFIG, not both');
	}
	if (!baseRef) {
		throw new Error('INPUT_BASE_REF is required in filter mode');
	}

	const policyConfig = configPath ? parsePolicyConfig(readFileSync(configPath, 'utf-8')) : null;
	const legacyFilters = configPath ? null : parseFilters(/** @type {string} */ (filtersInput));

	const headRef = resolveHeadRef();
	let changedFiles = getChangedFiles(baseRef, headRef);
	let addedFiles = getAddedFiles(baseRef, headRef);
	const mergeBase = getMergeBase(headRef);
	let diffBase = mergeBase;
	let isIncremental = false;

	console.log(`Diffing ${headRef} against ${baseRef}`);
	console.log(`Merge base: ${mergeBase}`);

	const lastGreenSha = process.env.INPUT_INCREMENTAL_BASE;
	if (lastGreenSha) {
		const incremental = getIncrementalChanges(lastGreenSha, headRef);
		if ('reason' in incremental) {
			console.log(
				`Testing the whole PR, not the changes since ${lastGreenSha}: ${incremental.reason}`,
			);
		} else {
			console.log(`Testing only the changes since ${lastGreenSha}, which passed CI`);
			changedFiles = incremental.changedFiles;
			addedFiles = incremental.addedFiles;
			diffBase = lastGreenSha;
			isIncremental = true;
		}
	}
	console.log(`Changed files (${changedFiles.length}):`);
	for (const f of changedFiles) {
		console.log(`  ${f}`);
	}

	/** @type {Record<string, boolean>} */
	let results;

	if (policyConfig) {
		const context = readPolicyContext();
		console.log(
			`Policy context: event=${context.eventName || '(unset)'} repo=${context.repository || '(unset)'} fork=${context.isFork} draft=${context.isDraft} labels=[${context.labels.join(', ')}]`,
		);
		const evaluated = evaluatePolicy(policyConfig, changedFiles, context);
		results = evaluated.results;
		for (const name of policyConfig.filters.keys()) {
			console.log(`Filter "${name}": ${results[name]} (${evaluated.reasons[name]})`);
		}
	} else {
		results = {};
		for (const [name, patterns] of /** @type {Map<string, string[]>} */ (legacyFilters)) {
			const matched = evaluateFilter(changedFiles, patterns);
			results[name] = matched;
			console.log(`Filter "${name}": ${matched}`);
		}
	}

	setOutput('results', JSON.stringify(results));
	setOutput('changed-files', formatChangedFilesOutput(changedFiles));
	setOutput('added-files', formatChangedFilesOutput(addedFiles));
	setOutput('base-ref', baseRef);
	setOutput('merge-base', mergeBase);
	setOutput('diff-base', diffBase);
	setOutput('incremental', String(isIncremental));
}

// --- Mode: validate ---

export function runValidate() {
	const raw = process.env.INPUT_JOB_RESULTS;
	if (!raw) {
		throw new Error('INPUT_JOB_RESULTS is required in validate mode');
	}

	/** @type {Record<string, { result: string }>} */
	const jobResults = JSON.parse(raw);
	const problems = [];

	for (const [job, data] of Object.entries(jobResults)) {
		if (data.result === 'failure') problems.push(`${job}: failed`);
		if (data.result === 'cancelled') problems.push(`${job}: cancelled`);
	}

	if (problems.length > 0) {
		console.error('Required checks failed:');
		for (const p of problems) {
			console.error(`  - ${p}`);
		}
		process.exit(1);
	}

	console.log('All required checks passed:');
	for (const [job, data] of Object.entries(jobResults)) {
		console.log(`  ${job}: ${data.result}`);
	}
}

// --- Main (only when run directly, not when imported by tests) ---

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
	const mode = process.env.INPUT_MODE;
	if (mode === 'filter') {
		runFilter();
	} else if (mode === 'validate') {
		runValidate();
	} else {
		throw new Error(`Unknown mode: "${mode}". Expected "filter" or "validate".`);
	}
}
