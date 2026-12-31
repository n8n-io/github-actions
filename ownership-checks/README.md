# ownership-checks

Reusable workflow that enforces `OWNERS` and optionally posts an ownership comment.
The workflow publishes `Required Reviews` directly. The `required(k)` rule needs
`k` approvals from owners other than the author. For `involved(k)`, an
author who's an active team member, or who is the user owner, counts as one of the `k` reviewers. Counts are
1–5 and default to 1. The action reads `OWNERS` from the default branch, keeps reviews
and memberships live, and evaluates PRs one run at a time per PR. The verdict
uses only GitHub. The optional ownership comment is best effort and runs in a
separate job that calls DevHub.

## Layout

| Path | Role |
|------|------|
| [`.github/workflows/ownership-checks.yml`](../.github/workflows/ownership-checks.yml) | Dispatches evaluations and optional comments |
| [`actions/call-devhub`](./actions/call-devhub) | Gets a GitHub Actions OIDC token and calls a DevHub CI API, with retries |
| [`actions/required-reviews`](./actions/required-reviews) | Evaluates required reviews and publishes the status using the configured GitHub App |
| [`actions/validate-owners`](./actions/validate-owners) | Checks OWNERS syntax, duplicate patterns, and patterns that do not exist in the checkout |
| [`scripts/owners.mjs`](./scripts/owners.mjs) | The OWNERS parser and review rules. The actions use it, and other repositories can [install it](#using-the-owners-module-in-another-repository) |
| [`actions/assign-reviewers`](./actions/assign-reviewers) | Requests all, required, or label-selected owner teams and users on events selected by the calling repository |

## Reviewer assignment

Use the [assign-reviewers action](./actions/assign-reviewers) to request reviews
without running the required-review workflow. Set `owners` to `all`, `required`,
or `labels`. Each repository chooses its triggers in its own workflow. Examples
cover [label-only assignment](./examples/assign-reviewers-labels.yml) and
[draft-to-ready assignment](./examples/assign-reviewers-ready.yml).

The action shares its OWNERS parser with required-review checks. It is released
as part of `ownership-checks`.

## Validating OWNERS

Use the validate-owners action in a `pull_request` workflow that checks out the
repository. It fails when `OWNERS` has a syntax error, a duplicate pattern, or a
pattern that does not exist in the checkout. It does not check that teams, team
aliases, or users exist: a handle that is not in `TEAM_ALIASES` is read as a
team.

```yaml
- uses: actions/checkout@<sha>
  with:
    persist-credentials: false
- uses: n8n-io/github-actions/ownership-checks/actions/validate-owners@<sha> # ownership-checks/vX.Y.Z
```

Set `owners-file` for an `OWNERS` file at a different path, and
`working-directory` if the checkout is not in the workspace root.

## Using the OWNERS module in another repository

A Node.js service can use the same parser and review rules as the actions.
Install `ownership-checks` as a git dependency, pinned to a commit like the
actions:

```json
"@n8n/ownership-checks": "github:n8n-io/github-actions#<sha>&path:/ownership-checks"
```

```ts
import { fetchTeamAliases, parseOwners, resolveOwnership } from '@n8n/ownership-checks/owners';

const { aliases, rulesVersion } = await fetchTeamAliases();
const entries = parseOwners(ownersContent, aliases);
const { teams, rules } = resolveOwnership(changedFiles, entries, { requiredOnly: true });
```

`owners` maps each owner of an `OWNERS` rule to the changed paths that it owns,
so each path counts once. Its keys are lowercase handles, and a user owner has
no `user:` prefix: `user:@Alice` is `@alice`. `teams` maps each team or user after
[team aliases](#team-aliases) are expanded. `rules` has one review rule for each
owner group with a `required` or `involved` option on a non-test path.
`otherPaths` lists the changed paths that no rule in `rules` covers.

The module has no dependencies. `fetchTeamAliases` reads `TEAM_ALIASES` from the
`main` branch of this repository. Without aliases, `parseOwners` reads an alias
as a team. `rulesVersion` changes with the module and the aliases; put it in the
keys of cached OWNERS results.

To change the module in this repository, run `pnpm build:types` and commit
`ownership-checks/types/owners.d.mts`.

## Authentication

DevHub calls use no shared secret. The job requests a GitHub Actions OIDC token for the
audience `devhub` (`permissions: id-token: write`), and DevHub verifies it.
DevHub only accepts tokens from `n8n-io` repositories and takes the repository
and the run from the token, so a repository can only act on its own pull
requests. DevHub (n8n-io/developer-platform-hub#6) only accepts calls from
this workflow. It accepts any commit of it, so a repository that pins an older
version keeps working, and a fix here reaches a repository when it updates its
pin.

Required reviews need a GitHub App installed on the calling repository. Grant
repository permissions **Contents: read**, **Pull requests: read**, and
**Commit statuses: write**, plus the organization permission **Members: read**.
Pass the credentials for the App trusted by the ruleset as
`required-reviews-app-id` and `required-reviews-app-key`. Limit access to the
private key to participating repositories. The workflow uses a short-lived
installation token scoped to the calling repository. Never use a PR checkout in
this workflow.

## Usage

Add a workflow like this to the repository and replace the pinned SHA and
version comment with the release you are using. The
triggers decide which checks can run; each step ignores the events that cannot
change its result.

```yaml
name: 'CI: Ownership'

on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review, edited, labeled, unlabeled]
  pull_request_review:
    types: [submitted, edited, dismissed]
  merge_group:
  workflow_dispatch:
    inputs:
      pr_number:
        description: 'Pull request to evaluate again'
        required: true
        type: string

permissions: {}

jobs:
  ownership:
    uses: n8n-io/github-actions/.github/workflows/ownership-checks.yml@<sha> # ownership-checks/v2.0.0
    permissions:
      id-token: write
      pull-requests: read
    with:
      pull-request-number: ${{ inputs.pr_number }}
    secrets:
      required-reviews-app-id: ${{ secrets.REQUIRED_REVIEWS_APP_ID }}
      required-reviews-app-key: ${{ secrets.REQUIRED_REVIEWS_APP_PRIVATE_KEY }}
```

`pull_request_target` is safe here: no job checks out or runs code from the pull
request. It also covers fork pull requests, which get no `id-token` on
`pull_request` events.

Reviews on a fork pull request run without an `id-token`. To evaluate them too,
add a `workflow_run` trigger for a workflow that runs on `pull_request_review`
with the types `submitted`, `edited`, and `dismissed`, or with no type filter.
The job looks up the open pull request whose head is that run's head:

```yaml
  workflow_run:
    workflows: ['Util: Notify PR Status']
    types: [completed]
```

To evaluate a pull request again, for example after a team membership change,
dispatch the workflow with its number.

## Rolling out the action as publisher

1. Release the new workflow. Before changing the monorepo pin, install and
   configure the App and exercise PR and merge queue publication on a test
   ruleset. The production ruleset must require `Required Reviews` from the
   configured App, not from any publisher. If the App is already the required
   publisher, the ruleset can stay unchanged. Prefer a dedicated App over
   distributing an existing App's broader private key.
2. Update the pin and pass both App secrets in the monorepo caller. To retain
   the existing DevHub App as publisher, map `N8N_DEVHUB_APP_ID` and
   `N8N_DEVHUB_PRIVATE_KEY`. If using a new
   App, coordinate the ruleset update in the same cutover; otherwise GitHub
   ignores the new publisher's status. Let old runs finish and re-evaluate open
   PRs. If the publisher changes, let the queue drain or requeue entries so
   their commits get a status from the new publisher. There may be a short
   merge pause while statuses are repopulated.

To roll back, restore the previous pin and, if it changed, the original
publisher in the ruleset. Re-evaluate the affected PRs.

## Requirements

- An `OWNERS` file at the root of the default branch. Each line is a pattern
  (`*`, a repo-relative directory such as `packages/cli/`, or an exact
  repo-relative path), one owner, and optionally `required` or `involved`. The
  owner is an `@n8n-io/<team>` handle, a [team alias](#team-aliases), or a
  `user:@<login>` [GitHub user](#user-owners). A repository without an `OWNERS` file gets an
  `error` status.
- An optional `.autoapproveignore` file at the root of the default branch. Each
  non-empty line is a glob pattern supporting `*`, `**` (including dotfiles),
  `?`, and character classes (`[...]`, `[!...]`). Leading `/` anchors a pattern
  to the repository root, trailing `/` matches directories, `#` starts a
  comment, and `!` negates a match. Patterns are evaluated in order with last
  match wins; `./`-prefixed patterns are rejected. If any changed file in a PR
  (including the previous path of a rename) matches `.autoapproveignore`, an
  `n8n-release-helper[bot]` approval does not override the `OWNERS` checks.
- `DEVHUB_URL` (or `devhub-url`) is only used for the ownership comment. Without
  it, the comment job is skipped.

A DevHub outage does not affect the verdict. Failure to verify approvals
against GitHub still does not produce a pass.

## User owners

An `OWNERS` rule can name a GitHub user in place of a team. Put `user:` before
the user handle:

```
packages/cli/src/sso/  user:@alice  required
packages/cli/src/ldap/ user:@bob    involved
```

The prefix keeps a team handle without its team, such as `@n8n-io`, an invalid
rule.

- `required`: An approval from that user is necessary. The PR author cannot
  approve their own PR, so a PR from that user stays pending. Use `involved`
  if the owner can change these files without a second review.
- `involved`: The user must approve, or must be the PR author.
- The count must be 1. A rule such as `user:@alice required(2)` is not valid.
- The user must be an active member of the organization. If the user leaves,
  the rule cannot pass until `OWNERS` names a different owner.

Reviewer assignment requests a review from the user, except when the user is
the PR author. The user must have read access to the repository. Each user gets
a separate request. If GitHub rejects a user with HTTP 422 (the user cannot
review), the action writes a warning and still requests the other owners. Other
errors fail the run. If GitHub rejects every user and no teams match, the run
fails. Team aliases cannot name users.

## Approvals for required files only

A reviewer can approve only the files that have a `required` or `involved`
owner. To do this, write `!required` in the approval message. The marker is
not case-sensitive. A letter, digit, `_`, or `-` must not touch it, so
`!required.` and `(!required)` count, but `LGTM!required` and
`!required-reviews` do not. GitHub counts
this approval for the general approval rule of the branch, but the approval
does not cover the other files in the PR. Other files are files without an
owner, files with an owner but no `required` or `involved` option, and test
files.

- A `!required` approval counts toward owner rules as usual.
- If the PR has other files and all approvals use `!required`,
  `Required Reviews` stays `pending` with
  `Waiting for approval from: any reviewer without !required for <n> other files`.
- One approval without `!required` removes this block. The reviewer must not
  be the author and must have write or admin access to the repository. GitHub
  does not count approvals from other users, so they do not remove the block.
- The latest approval of each reviewer applies. To change it, edit the
  approval message or submit a new approval. The `edited` review trigger
  makes the workflow evaluate the PR again after an edit.

PRs without a `!required` approval get the same result as before. When a PR
has other files and a `!required` approval, the check requires one full
approval. If the branch requires more than one approval, GitHub can count
`!required` approvals for the remaining approvals.

The check reads the current approval message. A user with write access can
edit the message of a review from a different user and remove `!required`.
GitHub keeps the edit history of the review, so you can find such edits. The
result is then the same as an approval without `!required`.

## Team aliases

An `OWNERS` rule can use an alias from [`TEAM_ALIASES`](./TEAM_ALIASES) in
place of a team handle. Each line is an alias handle, `or` or `and`, and one or
more team handles:

```
@n8n-io/ai                    or   @n8n-io/ai-agents @n8n-io/ai-assistant @n8n-io/ai-trust
@n8n-io/developer-experience  or   @n8n-io/qa-dx
```

- `or` (any team): The alias is one owner. An approval from an active member
  of any listed team counts. For `involved(k)`, an author who is an active
  member of any listed team counts as one reviewer.
- `and` (all teams): Each listed team is a separate owner, as if `OWNERS` had
  one rule for each team. Each team must give the approvals that the rule
  requires.

For example, with these aliases and `OWNERS` rules:

```
# TEAM_ALIASES
@n8n-io/ai     or   @n8n-io/ai-agents @n8n-io/ai-trust
@n8n-io/infra  and  @n8n-io/platform @n8n-io/security

# OWNERS
packages/ai/     @n8n-io/ai     required
packages/infra/  @n8n-io/infra  required(2)
```

- A change in `packages/ai/` needs 1 approval from a member of `ai-agents` or
  `ai-trust`.
- A change in `packages/infra/` needs 2 approvals from members of `platform`
  and 2 approvals from members of `security`. A reviewer who is a member of
  both teams counts for each team.

Reviewer assignment requests every listed team for both modes. An alias has
priority over a GitHub team with the same handle. Targets must be teams in the
same organization as the alias, not other aliases.

The actions read `TEAM_ALIASES` from the `main` branch each time they run, so a
change applies when it merges, with no release and no pin update. GitHub can
serve the old file for up to 5 minutes. A read is tried 3 times. When the file
cannot be read or is not valid, the required reviews status is `error` and
reviewer assignment fails. CI parses the file before a merge.

DevHub reads the same file and keeps it for 5 minutes. When a read fails, DevHub
uses the last aliases that it read.

## Inputs

| Input | Required | Description |
|-------|----------|-------------|
| `required-reviews` | no | Write the `Required Reviews` status and pass merge queue commits. Defaults to `true` |
| `ownership-comment` | no | Post or update the PR review overview comment. Defaults to `true` |
| `pull-request-number` | on `workflow_dispatch` | Pull request to evaluate |
| `devhub-url` | no | DevHub base URL for the ownership comment. Defaults to the `DEVHUB_URL` variable |

## Permissions

Grant `pull-requests: read` and `id-token: write` in the caller as shown above.
Only the ownership comment job uses `id-token: write`. When
`required-reviews` is enabled, pass the App ID and private key via
`required-reviews-app-id` and `required-reviews-app-key`.
