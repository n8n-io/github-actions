/** @param {string} content @returns {TeamAliases} */
export function parseTeamAliases(content: string): TeamAliases;
/**
 * `rulesVersion` changes with this module or the aliases; use it in keys of cached OWNERS results.
 * @param {string} content
 * @returns {{ aliases: TeamAliases, rulesVersion: string }}
 */
export function loadTeamAliases(content: string): {
    aliases: TeamAliases;
    rulesVersion: string;
};
/**
 * The text of `TEAM_ALIASES` on main. Reads again after a 429, a 5xx, a timeout or a network error.
 * @param {{ fetcher?: typeof fetch, wait?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<string>}
 */
export function fetchTeamAliasesContent({ fetcher, wait }?: {
    fetcher?: typeof fetch;
    wait?: (ms: number) => Promise<void>;
}): Promise<string>;
/** @param {{ fetcher?: typeof fetch, wait?: (ms: number) => Promise<void> }} [options] */
export function fetchTeamAliases(options?: {
    fetcher?: typeof fetch;
    wait?: (ms: number) => Promise<void>;
}): Promise<{
    aliases: TeamAliases;
    rulesVersion: string;
}>;
/**
 * @param {ReviewRule} rule
 * @param {number} approvals Approvals from owners other than the author.
 * @param {boolean} authorIsMember
 */
export function missingApprovals(rule: ReviewRule, approvals: number, authorIsMember: boolean): number;
/** @param {string} content @param {TeamAliases} [aliases] From `fetchTeamAliases`. Without them, an alias is read as a team. @returns {OwnersEntry[]} */
export function parseOwners(content: string, aliases?: TeamAliases): OwnersEntry[];
/**
 * Finds duplicate patterns and patterns that do not match the repository.
 * @param {OwnersEntry[]} entries
 * @param {(pattern: string) => 'file' | 'directory' | null} pathKind
 * @returns {string[]}
 */
export function validateOwners(entries: OwnersEntry[], pathKind: (pattern: string) => "file" | "directory" | null): string[];
/**
 * `rules` holds only the required and involved rules of non-test paths, in each mode.
 * `otherPaths` holds the paths that no rule in `rules` covers.
 * @param {ChangedFile[]} files
 * @param {string | OwnersEntry[]} owners OWNERS content or parsed entries.
 * @param {{ requiredOnly?: boolean, aliases?: TeamAliases }} [options] `aliases` applies only to OWNERS content.
 */
export function resolveOwnership(files: ChangedFile[], owners: string | OwnersEntry[], { requiredOnly, aliases }?: {
    requiredOnly?: boolean;
    aliases?: TeamAliases;
}): {
    teams: Record<string, string[]>;
    owners: Record<string, string[]>;
    rules: Record<string, ReviewRule>;
    otherPaths: string[];
};
/** @param {ChangedFile[]} files @param {string | OwnersEntry[]} owners @param {TeamAliases} [aliases] */
export function resolveRequiredTeams(files: ChangedFile[], owners: string | OwnersEntry[], aliases?: TeamAliases): {
    teams: Record<string, string[]>;
    owners: Record<string, string[]>;
    rules: Record<string, ReviewRule>;
    otherPaths: string[];
};
/** @param {ChangedFile[]} files @param {string | OwnersEntry[]} owners @param {boolean} requiredOnly @param {TeamAliases} [aliases] */
export function resolveOwnerHandles(files: ChangedFile[], owners: string | OwnersEntry[], requiredOnly: boolean, aliases?: TeamAliases): string[];
export function isUserHandle(handle: string): boolean;
export const teamAliasesUrl: "https://raw.githubusercontent.com/n8n-io/github-actions/main/ownership-checks/TEAM_ALIASES";
export function isTestFile(path: string): boolean;
export function ownerName(handle: string): string;
export type ChangedFile = {
    filename: string;
    previous_filename?: string;
};
export type ReviewRule = {
    teams: string[];
    approvals: number;
    involved: number;
    files: string[];
};
export type OwnersEntry = {
    pattern: string;
    owner: string;
    groups: string[][];
    review?: "required" | "involved";
    count: number;
    line: number;
};
export type TeamAliases = Map<string, string[][]>;
