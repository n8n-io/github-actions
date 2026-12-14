# ci-filter

Filter CI jobs by changed files and validate required job results. Zero runtime
dependencies — runs directly on `node`.

## Modes

- **`filter`**: Computes PR-only changed files (merge-base scoped, shallow-clone
  safe, stacked-PR safe, optional incremental delta) and evaluates either a
  declarative YAML policy file (`config`) or an inline gitignore-style DSL
  (`filters`).
- **`validate`**: Checks the JSON `needs` context of required jobs and fails if
  any job failed or was cancelled. Skipped jobs are treated as passing so
  path-filtered jobs can sit behind a single required gate.

## Usage

### Declarative policy config (`config`)

```yaml
- uses: actions/checkout@<sha>
  with:
    fetch-depth: 0 # or shallow — ci-filter deepens until the merge base is reachable

- id: ci-filter
  uses: n8n-io/github-actions/ci-filter@<sha> # v1.0.0
  with:
    mode: filter
    config: .github/ci-filters/pull-requests.yml
```

### Inline filter DSL (`filters`)

```yaml
- id: ci-filter
  uses: n8n-io/github-actions/ci-filter@<sha> # v1.0.0
  with:
    mode: filter
    filters: |
      workflows: .github/**
      app:
        **
        !**/*.md
```

### Validate required jobs (`mode: validate`)

No repository checkout is needed for `validate` mode.

```yaml
required-checks:
  needs: [build, unit, e2e]
  if: always()
  runs-on: ubuntu-latest
  steps:
    - uses: n8n-io/github-actions/ci-filter@<sha> # v1.0.0
      with:
        mode: validate
        job-results: ${{ toJSON(needs) }}
```

## Policy YAML format

`config` points to a YAML file in the calling repository using a strict,
zero-dependency subset with three top-level sections:

```yaml
defaults:
  on: [pull_request] # events allowed (fail-closed default: [pull_request])
  forks: false       # allow fork PRs (fail-closed default: false)
  drafts: true       # allow draft PRs (default: true)
  repo: owner/name   # optional repository restriction ('*' or null clears it)

groups:
  non_ci:
    - '!.github/**'
    - '!**/*.md'

filters:
  unit:
    on: [pull_request, merge_group]
    forks: true
    paths:
      - '**'
      - '@non_ci'

  e2e:
    forks: true
    drafts: false
    force_label: force-e2e
    paths:
      - src/**

  prepare-docker:
    forks: true
    any_of: [e2e]
```

**Evaluation precedence per filter:**
`on` > `repo` > `forks` > `force_label` > `drafts` > `any_of` > `paths`

- `force_label` overrides `drafts: false` and `paths`, never `on`, `repo`, or `forks`.
- Path patterns use gitignore-style last-match-wins semantics with `!` negation and dotfile-safe `**` globs.
- `@group` references expand in place.

## Inputs

| Input | Required | Description |
|-------|----------|-------------|
| `mode` | yes | `filter` or `validate` |
| `filters` | no | Inline filter definitions (`mode=filter`, mutually exclusive with `config`) |
| `config` | no | Path to a declarative policy YAML file in the caller repo (`mode=filter`) |
| `base-ref` | no | Base branch for diff. Auto-detected from PR / merge group / repo default branch if omitted. |
| `job-results` | no | JSON `needs` context (`mode=validate`) |
| `incremental-base` | no | Full 40-char SHA of a previous green PR commit (`mode=filter`). Falls back to the full PR if unsafe. |

## Outputs (`mode=filter`)

| Output | Description |
|--------|-------------|
| `results` | JSON object `{ "<filter>": true\|false }` |
| `changed-files` | Newline-separated changed files (empty if count exceeds `CI_FILTER_MAX_CHANGED_FILES`, default `1000`) |
| `added-files` | Newline-separated files newly added in this PR |
| `base-ref` | Resolved base ref used for the diff |
| `merge-base` | Merge-base SHA between base ref and PR head |
| `diff-base` | `incremental-base` when incremental mode was used, otherwise `merge-base` |
| `incremental` | `'true'` when `changed-files` holds only the incremental delta |
