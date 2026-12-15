/** @param {string} content @returns {TeamAliases} */
export function parseTeamAliases(content: string): TeamAliases;
/**
 * @param {ReviewRule} rule
 * @param {number} approvals Approvals from owners other than the author.
 * @param {boolean} authorIsMember
 */
export function missingApprovals(rule: ReviewRule, approvals: number, authorIsMember: boolean): number;
/** @param {string} content @param {TeamAliases} [aliases] @returns {OwnersEntry[]} */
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
export const rulesVersion: string;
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
    noOverride: boolean;
};
export type OwnersEntry = {
    pattern: string;
    owner: string;
    groups: string[][];
    review?: "required" | "involved";
    count: number;
    noOverride: boolean;
    line: number;
};
export type TeamAliases = Map<string, string[][]>;
