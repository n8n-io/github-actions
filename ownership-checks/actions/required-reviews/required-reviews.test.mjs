import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createGitHubClient, runRequiredReviews } from './evaluate.mjs';
import { collectApprovers, matchesAutoapproveIgnore, resolveRequiredTeams } from './policy.mjs';
import { fetchTeamAliases, fetchTeamAliasesContent, isTestFile, loadTeamAliases, missingApprovals, ownerName, parseOwners, parseTeamAliases, resolveOwnership, teamAliasesUrl } from '../../scripts/owners.mjs';

const teamAliasesFile = readFileSync(new URL('../../TEAM_ALIASES', import.meta.url), 'utf8');

const repository = 'n8n-io/n8n';
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const defaultBranch = 'c'.repeat(40);
const ownersSha = 'd'.repeat(40);

function fixture({ files = [{ filename: 'src/service.ts' }], onFiles = () => {}, reviews, permissions = {}, repository: repoName = repository, autoapproveIgnore = null } = {}) {
  const statuses = [];
  const calls = [];
  const repo = { full_name: repoName, default_branch: 'master' };
  const pr = { number: 7, state: 'open', head: { sha: head, ref: 'feature', repo }, base: { sha: base, ref: 'master', repo }, labels: [] };
  const review = { user: { login: 'alice' }, state: 'APPROVED' };
  const membership = { state: 'active' };
  const owners = { text: '* @n8n-io/platform required' };
  const ignore = { text: autoapproveIgnore };
  const options = {
    repository: repoName,
    pullRequestNumber: 7,
    eventHeadSha: head,
    eventName: 'pull_request_review',
    runUrl: `https://github.com/${repoName}/actions/runs/1`,
    fetchAliases: async () => loadTeamAliases(teamAliasesFile),
    github: createGitHubClient('test-token', async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.includes('/statuses/')) {
        statuses.push({ sha: path.split('/').at(-1), ...JSON.parse(init.body) });
        return Response.json({});
      }
      if (path.endsWith('/pulls/7')) return Response.json(pr);
      if (path.endsWith('/ref/heads/master')) return Response.json({ object: { sha: defaultBranch } });
      if (path.endsWith('/contents/OWNERS')) {
        assert.equal(new URL(url).searchParams.get('ref'), defaultBranch);
        return Response.json({ type: 'file', encoding: 'base64', sha: ownersSha, content: Buffer.from(owners.text).toString('base64') });
      }
      if (path.endsWith('/contents/.autoapproveignore')) {
        assert.equal(new URL(url).searchParams.get('ref'), defaultBranch);
        if (ignore.text === null) return new Response(null, { status: 404 });
        return Response.json({ type: 'file', encoding: 'base64', sha: ownersSha, content: Buffer.from(ignore.text).toString('base64') });
      }
      if (path.endsWith('/files')) {
        onFiles(pr);
        return Response.json(files);
      }
      if (path.endsWith('/reviews')) return Response.json(reviews ?? [review]);
      if (path.endsWith('/memberships/alice')) return Response.json(membership);
      const access = /\/collaborators\/([^/]+)\/permission$/.exec(path);
      if (access) return access[1] in permissions ? Response.json({ permission: permissions[access[1]] }) : new Response(null, { status: 404 });
      assert.fail(`Unexpected request: ${path}`);
    }),
  };
  return { options, statuses, calls, review, membership, owners, ignore, pr };
}

test('each verdict uses GitHub for ownership, reviews, and team membership', async () => {
  const { options, calls, membership, review, statuses } = fixture();
  assert.equal(await runRequiredReviews(options), 'success');
  membership.state = 'pending';
  assert.equal(await runRequiredReviews(options), 'pending');
  membership.state = 'active';
  review.state = 'DISMISSED';
  assert.equal(await runRequiredReviews(options), 'pending');
  for (const endpoint of ['/files', '/OWNERS', '/reviews']) {
    assert.equal(calls.filter(path => path.endsWith(endpoint)).length, 3);
  }
  assert.equal(calls.filter(path => path.endsWith('/memberships/alice')).length, 2);
  assert.deepEqual(statuses.map(status => status.state), ['pending', 'success', 'pending', 'pending', 'pending', 'pending']);
  assert.ok(statuses.every(status => status.context === 'Required Reviews' && status.target_url === options.runUrl));
});

test('a PR changed during evaluation does not write success', async () => {
  const { options, statuses } = fixture({ onFiles: pr => { pr.base.sha = head; } });
  await assert.rejects(runRequiredReviews(options), /changed during/);
  assert.deepEqual(statuses.map(status => status.state), ['pending', 'error']);
});

test('a failed PR lookup replaces the known status on manual reevaluation', async () => {
  const { options, statuses } = fixture();
  const request = options.github.request;
  options.github.request = (path, init) => path.endsWith('/pulls/7') ? Promise.reject(new Error('GitHub unavailable')) : request(path, init);
  await assert.rejects(runRequiredReviews({ ...options, eventName: 'workflow_dispatch' }), /GitHub unavailable/);
  assert.deepEqual(statuses.map(({ sha, state }) => [sha, state]), [[head, 'error']]);
});

test('a PR already closed at lookup does not receive a status', async () => {
  const { options, pr, calls } = fixture();
  pr.state = 'closed';
  assert.equal(await runRequiredReviews(options), undefined);
  assert.deepEqual(calls, [`/repos/${repository}/pulls/7`]);
});

test('merge queue publishes to the queue SHA without reading the PR', async () => {
  const { options, calls, statuses } = fixture();
  await runRequiredReviews({ ...options, eventName: 'merge_group', sha: base });
  assert.deepEqual(calls, [`/repos/${repository}/statuses/${base}`]);
  assert.equal(statuses[0].state, 'success');
});

test('a delayed event reevaluates the current head instead of publishing a verdict on the old SHA', async () => {
  const { options, statuses } = fixture();
  assert.equal(await runRequiredReviews({ ...options, eventHeadSha: base }), 'success');
  assert.deepEqual(statuses.map(({ sha, state }) => [sha, state]), [[head, 'pending'], [base, 'pending'], [head, 'success']]);
});

test('a rejected status write on the stale event head does not block the current head', async () => {
  const { options, statuses } = fixture();
  const request = options.github.request;
  options.github.request = (path, init) => path.endsWith(`/statuses/${base}`) ? Promise.reject(new Error('Commit unavailable')) : request(path, init);
  assert.equal(await runRequiredReviews({ ...options, eventHeadSha: base }), 'success');
  assert.deepEqual(statuses.map(({ sha, state }) => [sha, state]), [[head, 'pending'], [head, 'success']]);
});

test('a capped GitHub diff does not count as a complete list of changed paths', async () => {
  const github = createGitHubClient('test-token', async () => Response.json(Array.from({ length: 100 }, () => ({ filename: 'src/service.ts' }))));
  await assert.rejects(github.pages('/files', 3_000), /reached 3000 entries/);
});

test('OWNERS honors the winning rule, both sides of a rename, and test exclusions', () => {
  const rules = '* @n8n-io/platform required\nlegacy/ @n8n-io/old required\ndocs/ @n8n-io/docs\n';
  const files = [
    { filename: 'src/service.ts', previous_filename: 'legacy/service.ts' },
    ...['legacy/service.spec.ts', 'src/test/helper.ts', 'src/tests/helper.ts', 'src/fixtures/helper.ts', 'src/__mocks__/helper.ts', 'docs/page.md'].map(filename => ({ filename })),
  ];
  const resolved = resolveRequiredTeams(files, rules);
  assert.deepEqual(resolved.otherPaths, ['docs/page.md', 'legacy/service.spec.ts', 'src/__mocks__/helper.ts', 'src/fixtures/helper.ts', 'src/test/helper.ts', 'src/tests/helper.ts']);
  assert.deepEqual(resolved.teams, {
    '@n8n-io/old': ['legacy/service.ts'],
    '@n8n-io/platform': ['src/service.ts'],
  });
});

test('OWNERS rejects unsupported glob and absolute path patterns', () => {
  for (const pattern of ['**/*.ts', '/src/', '/src/service.ts']) {
    assert.throws(() => resolveRequiredTeams([], `${pattern} @n8n-io/platform required`), /Unsupported OWNERS pattern on line 1/);
  }
});

test('required and involved counts apply together; the author only counts toward involved', async () => {
  const { options, owners, pr, statuses } = fixture({ files: [{ filename: 'src/service.ts' }, { filename: 'legacy/service.ts' }] });
  const request = options.github.request;
  options.github.request = (path, init) => path.endsWith('/memberships/author') ? Promise.resolve({ state: 'active' }) : request(path, init);
  owners.text = '* @n8n-io/platform involved(2)';
  pr.user = { login: 'author' };
  assert.equal(await runRequiredReviews(options), 'success');
  owners.text = '* @n8n-io/platform involved(3)\nsrc/ @n8n-io/platform required(1)';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: platform');
  owners.text = '* @n8n-io/platform involved(2)\nsrc/ @n8n-io/platform required(3)';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: 2 from platform');
  pr.user = { login: 'Alice' };
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: 3 from platform');
  const rules = '* @n8n-io/platform required(2)\nlegacy/ @n8n-io/platform involved(3)';
  assert.deepEqual(resolveRequiredTeams([{ filename: 'src/service.ts', previous_filename: 'legacy/service.ts' }], rules).rules, {
    '@n8n-io/platform': { teams: ['@n8n-io/platform'], approvals: 2, involved: 3, files: ['legacy/service.ts', 'src/service.ts'] },
  });
  for (const option of ['required(0)', 'involved(6)', 'required involved']) {
    assert.throws(() => resolveRequiredTeams([], `* @n8n-io/platform ${option}`), /Invalid OWNERS/);
  }
});

test('an or alias accepts approvals from members of any of its teams', async () => {
  const { options, owners, pr, statuses } = fixture();
  const members = new Set(['ai-trust/alice', 'ai-agents/author']);
  const request = options.github.request;
  options.github.request = (path, init) => {
    const membership = /\/teams\/([^/]+)\/memberships\/([^/]+)$/.exec(path);
    return membership ? Promise.resolve(members.has(`${membership[1]}/${membership[2]}`) ? { state: 'active' } : null) : request(path, init);
  };
  pr.user = { login: 'author' };
  owners.text = '* @n8n-io/AI required';
  assert.equal(await runRequiredReviews(options), 'success');
  assert.equal(statuses.at(-1).description, 'All required owner approvals are present (1 owner)');
  owners.text = '* @n8n-io/ai involved(2)';
  assert.equal(await runRequiredReviews(options), 'success');
  owners.text = '* @n8n-io/ai required(2)';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: ai-agents or ai-assistant or ai-trust');
  owners.text = '* @n8n-io/ai required\nsrc/ @n8n-io/developer-experience required';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: qa-dx');
});

test('OWNERS resolves or aliases to one rule and and aliases to one rule per team', () => {
  const aliases = parseTeamAliases('@acme/web or @acme/ui @acme/design # either\n@Acme/Release and @acme/qa @acme/ops\n');
  const rules = '* @acme/web required(2)\nrelease/ @acme/release involved\nrelease/notes.md @acme/qa required';
  const files = ['src/page.ts', 'release/plan.md', 'release/notes.md'].map(filename => ({ filename }));
  assert.deepEqual(resolveRequiredTeams(files, rules, aliases), {
    teams: {
      '@acme/design': ['src/page.ts'],
      '@acme/ui': ['src/page.ts'],
      '@acme/qa': ['release/notes.md', 'release/plan.md'],
      '@acme/ops': ['release/plan.md'],
    },
    owners: {
      '@acme/web': ['src/page.ts'],
      '@acme/release': ['release/plan.md'],
      '@acme/qa': ['release/notes.md'],
    },
    rules: {
      '@acme/design @acme/ui': { teams: ['@acme/design', '@acme/ui'], approvals: 2, involved: 0, files: ['src/page.ts'] },
      '@acme/qa': { teams: ['@acme/qa'], approvals: 1, involved: 1, files: ['release/notes.md', 'release/plan.md'] },
      '@acme/ops': { teams: ['@acme/ops'], approvals: 0, involved: 1, files: ['release/plan.md'] },
    },
    otherPaths: [],
  });
});

test('team aliases reject invalid, duplicate, cross-organization, and nested definitions', () => {
  for (const [text, error] of [
    ['@acme/web any @acme/ui', /Invalid team alias on line 1: the mode must be "or" or "and", not "any"/],
    ['@acme/web', /Invalid team alias on line 1: the mode must be "or" or "and", not ""/],
    ['@acme/web or', /Invalid team alias on line 1: no team handles follow the mode/],
    ['web or @acme/ui', /Invalid team alias on line 1: "web" is not an @org\/name handle/],
    ['@acme/web or acme/ui', /Invalid team alias on line 1: "acme\/ui" is not an @org\/team handle/],
    ['@acme/web or @acme/ui @Acme/UI', /Invalid team alias on line 1: "@Acme\/UI" occurs more than once/],
    ['@acme/web or @other/ui', /Invalid team alias on line 1: "@other\/ui" is not in @acme/],
    ['@acme/web or @acme/ui\n@Acme/Web and @acme/qa', /Duplicate team alias on line 2/],
    ['@acme/web or @acme/ui @acme/all\n@acme/all and @acme/qa', /line 1 targets an alias/],
  ]) {
    assert.throws(() => parseTeamAliases(text), error);
  }
});

test('a user owner accepts only that user\'s approval, and involved counts that user as author', async () => {
  const { options, owners, pr, statuses, calls, membership } = fixture();
  const request = options.github.request;
  options.github.request = (path, init) => path === '/orgs/n8n-io/memberships/bob' ? Promise.resolve({ state: 'active' }) : request(path, init);
  owners.text = '* user:@Alice required';
  assert.equal(await runRequiredReviews(options), 'success');
  assert.equal(statuses.at(-1).description, 'All required owner approvals are present (1 owner)');
  assert.ok(calls.includes('/orgs/n8n-io/memberships/alice'));
  membership.state = 'pending';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: @alice');
  membership.state = 'active';
  owners.text = '* user:@bob required';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: @bob');
  pr.user = { login: 'Bob' };
  owners.text = '* user:@bob involved';
  assert.equal(await runRequiredReviews(options), 'success');
  owners.text = '* user:@bob required';
  assert.equal(await runRequiredReviews(options), 'pending');
  owners.text = '* @n8n-io/platform required\nsrc/ user:@alice required';
  assert.equal(await runRequiredReviews(options), 'success');
  assert.equal(statuses.at(-1).description, 'All required owner approvals are present (1 owner)');
  owners.text = '* @n8n-io/platform required\n* user:@carol required';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: @carol');
});

test('OWNERS accepts user handles with a count of 1 and rejects invalid user handles', () => {
  const files = [{ filename: 'src/service.ts' }, { filename: 'docs/page.md' }];
  assert.deepEqual(resolveRequiredTeams(files, '* user:@Alice required\ndocs/ user:@bob-smith involved(1)'), {
    teams: { '@alice': ['src/service.ts'], '@bob-smith': ['docs/page.md'] },
    owners: { '@alice': ['src/service.ts'], '@bob-smith': ['docs/page.md'] },
    rules: {
      '@alice': { teams: ['@alice'], approvals: 1, involved: 0, files: ['src/service.ts'] },
      '@bob-smith': { teams: ['@bob-smith'], approvals: 0, involved: 1, files: ['docs/page.md'] },
    },
    otherPaths: [],
  });
  for (const owner of ['user:@alice required(2)', 'user:@alice involved(3)', 'user:@-alice', 'user:@alice-', 'user:@alice--bob',
    'user:@alice_b', `user:@${'a'.repeat(40)}`, 'user:alice', 'user:@n8n-io/platform', 'User:@alice', '@alice', '@n8n-io']) {
    assert.throws(() => resolveRequiredTeams([], `* ${owner}`), /Invalid OWNERS rule on line 1/);
  }
});

test('parsed entries keep their line, owner, and alias groups, and resolve like OWNERS content', () => {
  const aliases = parseTeamAliases('@acme/web or @acme/ui @acme/design');
  const content = '# comment\n* @acme/web\n\ndocs/ user:@Alice required';
  const entries = parseOwners(content, aliases);
  assert.deepEqual(entries, [
    { pattern: '*', owner: '@acme/web', groups: [['@acme/design', '@acme/ui']], review: undefined, count: 1, line: 2 },
    { pattern: 'docs/', owner: '@alice', groups: [['@alice']], review: 'required', count: 1, line: 4 },
  ]);
  const files = [{ filename: 'docs/a.md' }, { filename: 'src/a.test.ts' }];
  assert.deepEqual(resolveOwnership(files, entries), resolveOwnership(files, content, { aliases }));
  assert.deepEqual(resolveOwnership(files, entries).teams, { '@alice': ['docs/a.md'], '@acme/design': ['src/a.test.ts'], '@acme/ui': ['src/a.test.ts'] });
});

test('shared helpers name owners, find test files, and count missing approvals', () => {
  assert.equal(ownerName('@n8n-io/platform'), 'platform');
  assert.equal(ownerName('@alice'), '@alice');
  assert.ok(isTestFile('src/page.test.tsx') && isTestFile('src/__mocks__/x.ts') && !isTestFile('src/page.tsx'));
  assert.equal(missingApprovals({ teams: [], approvals: 1, involved: 2, files: [] }, 0, true), 1);
});

test('OWNERS matches the catch-all, directory, and exact-path shapes only', () => {
  const content = '* @n8n-io/default\npackages/cli/ @n8n-io/cli\npackages/cli/src/config.ts @n8n-io/config';
  const owner = filename => Object.keys(resolveOwnership([{ filename }], content).teams)[0];
  assert.equal(owner('packages/cli/nested/deep/worker.ts'), '@n8n-io/cli');
  assert.equal(owner('packages/cli/src/config.ts'), '@n8n-io/config');
  assert.equal(owner('packages/cli/src/configXts'), '@n8n-io/cli');
  for (const filename of ['packages/cli-extra/index.ts', 'nested/packages/cli/index.ts', 'packages/cli']) {
    assert.equal(owner(filename), '@n8n-io/default', filename);
  }
  for (const pattern of ['packages/cli/**', 'packages/*/src/', '*.md', 'docs/file?.md', 'docs/[ab].md', '**']) {
    assert.throws(() => parseOwners(`* @n8n-io/default\n${pattern} @n8n-io/cli`), /Unsupported OWNERS pattern on line 2/, pattern);
  }
});

test('OWNERS keeps the highest required and involved counts of each owner', () => {
  const content = 'a/ @n8n-io/cli required\nb/ @n8n-io/cli required(3)\nc/ @n8n-io/cli involved(4)\nd/ @n8n-io/qa involved\ne/ @n8n-io/qa involved(2)';
  const rules = resolveRequiredTeams(['a', 'b', 'c', 'd', 'e'].map(dir => ({ filename: `${dir}/1.ts` })), content).rules;
  assert.deepEqual(Object.fromEntries(Object.entries(rules).map(([key, { approvals, involved }]) => [key, { approvals, involved }])), {
    '@n8n-io/cli': { approvals: 3, involved: 4 },
    '@n8n-io/qa': { approvals: 0, involved: 2 },
  });
});

test('OWNERS rejects patterns with empty, dot, or parent segments, or a backslash', () => {
  for (const pattern of ['packages//cli/', 'packages/./cli/', '../x.ts', 'a/../b/', 'packages/cli/.', 'a\\b.ts', '//']) {
    assert.throws(() => parseOwners(`${pattern} @n8n-io/cli`), /Unsupported OWNERS pattern on line 1/, pattern);
  }
});

test('results do not share arrays with the team aliases or the parsed entries', () => {
  const aliases = parseTeamAliases('@acme/web or @acme/ui @acme/design');
  const [entry] = parseOwners('* @acme/web required', aliases);
  entry.groups[0].push('@acme/other');
  assert.deepEqual(parseOwners('* @acme/web required', aliases)[0].groups, [['@acme/design', '@acme/ui']]);
  const entries = parseOwners('* @acme/web required', aliases);
  resolveOwnership([{ filename: 'a.ts' }], entries).rules['@acme/design @acme/ui'].teams.push('@acme/other');
  assert.deepEqual(entries[0].groups, [['@acme/design', '@acme/ui']]);
});

test('all-owner resolution keeps rules for required non-test paths only, and counts each path once per owner', () => {
  const aliases = parseTeamAliases('@acme/release and @acme/qa @acme/ops');
  const content = '* @acme/release required\ndocs/ @acme/docs';
  const files = ['src/a.ts', 'src/a.test.ts', 'docs/b.md'].map(filename => ({ filename }));
  const result = resolveOwnership(files, content, { aliases });
  assert.deepEqual(result.owners, { '@acme/docs': ['docs/b.md'], '@acme/release': ['src/a.test.ts', 'src/a.ts'] });
  assert.deepEqual(Object.values(result.rules).map(({ teams, files }) => [teams, files]), [[['@acme/qa'], ['src/a.ts']], [['@acme/ops'], ['src/a.ts']]]);
  assert.throws(() => resolveOwnership(files, parseOwners(content, aliases), { aliases }), /Parse OWNERS with the aliases/);
});

test('the team aliases come from main, and their rules version changes with the module and the aliases', async () => {
  const requests = [];
  const loaded = await fetchTeamAliases({
    fetcher: async (url, init) => {
      requests.push([url, init.redirect]);
      return new Response(teamAliasesFile);
    },
  });
  assert.deepEqual(requests, [[teamAliasesUrl, 'error']]);
  assert.equal(teamAliasesUrl, 'https://raw.githubusercontent.com/n8n-io/github-actions/main/ownership-checks/TEAM_ALIASES');
  assert.deepEqual(loaded.aliases.get('@n8n-io/developer-platform'), [['@n8n-io/qa-dx']]);
  const module = readFileSync(new URL('../../scripts/owners.mjs', import.meta.url));
  assert.equal(loaded.rulesVersion, createHash('sha256').update(module).update(teamAliasesFile).digest('hex').slice(0, 16));
  assert.notEqual(loadTeamAliases('').rulesVersion, loaded.rulesVersion);
  await assert.rejects(fetchTeamAliases({ fetcher: async () => new Response('@n8n-io/web any @n8n-io/ui') }), /Invalid team alias/);
});

test('a read of the team aliases is tried again after a 429, a 5xx, a timeout or a network error, but not after a 404', async () => {
  const read = async (answers) => {
    const waits = [];
    let calls = 0;
    const fetcher = async () => {
      const answer = answers[calls++];
      if (answer instanceof Error) throw answer;
      if (answer === 'body timeout') return { ok: true, status: 200, text: async () => { throw new Error('The operation timed out'); } };
      return new Response(answer === 200 ? 'text' : '', { status: answer });
    };
    const result = await fetchTeamAliasesContent({ fetcher, wait: async ms => { waits.push(ms); } }).catch(error => error);
    return { result: result instanceof Error ? result.message : result, calls, waits };
  };
  assert.deepEqual(await read([429, new Error('timeout'), 200]), { result: 'text', calls: 3, waits: [1000, 3000] });
  assert.deepEqual(await read(['body timeout', 200]), { result: 'text', calls: 2, waits: [1000] });
  assert.deepEqual(await read([502, 503, 500]), { result: 'Could not read TEAM_ALIASES: HTTP 500', calls: 3, waits: [1000, 3000] });
  assert.deepEqual(await read([404]), { result: 'Could not read TEAM_ALIASES: HTTP 404', calls: 1, waits: [] });
});

test('a failed read of the team aliases writes an error status', async () => {
  const { options, statuses } = fixture();
  options.fetchAliases = async () => { throw new Error('Could not read TEAM_ALIASES: HTTP 503'); };
  await assert.rejects(runRequiredReviews(options), /HTTP 503/);
  assert.deepEqual(statuses.map(status => status.state), ['pending', 'error']);
});

test('a !required approval covers only files with a required owner', async () => {
  const reviews = [{ user: { login: 'alice' }, state: 'APPROVED', body: 'Platform part LGTM !required' }];
  const files = [{ filename: 'src/service.ts' }, { filename: 'docs/page.md' }];
  const { options, owners, statuses } = fixture({ files, reviews, permissions: { bob: 'write' } });
  owners.text = '* @n8n-io/platform required\ndocs/ @n8n-io/docs';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: any reviewer without !required for 1 other file');
  owners.text = '* @n8n-io/platform required';
  assert.equal(await runRequiredReviews(options), 'success');
  owners.text = '* @n8n-io/docs';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: any reviewer without !required for 2 other files');
  reviews.push({ user: { login: 'bob' }, state: 'APPROVED', body: '' });
  assert.equal(await runRequiredReviews(options), 'success');
  owners.text = '* @n8n-io/platform required(2)\ndocs/ @n8n-io/docs';
  reviews.pop();
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: platform, any reviewer without !required for 1 other file');
});

test('only a full approval that GitHub counts removes the !required block', async () => {
  const reviews = [
    { user: { login: 'alice' }, state: 'APPROVED', body: '!required' },
    { user: { login: 'outsider' }, state: 'APPROVED', body: 'LGTM' },
    { user: { login: 'reader' }, state: 'APPROVED', body: 'LGTM' },
  ];
  const files = [{ filename: 'src/service.ts' }, { filename: 'docs/page.md' }];
  const permissions = { reader: 'read', alice: 'write' };
  const { options, owners, statuses, calls } = fixture({ files, reviews, permissions });
  owners.text = 'src/ @n8n-io/platform required';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: any reviewer without !required for 1 other file');
  assert.equal(calls.filter(path => path.endsWith('/alice/permission')).length, 0);
  reviews.push({ user: { login: 'maintainer' }, state: 'APPROVED', body: '' });
  permissions.maintainer = 'admin';
  assert.equal(await runRequiredReviews(options), 'success');
  assert.equal(statuses.at(-1).description, 'All required owner approvals are present (1 owner)');
});

test('a rename without a required owner counts as one other file', async () => {
  const reviews = [{ user: { login: 'alice' }, state: 'APPROVED', body: '!required' }];
  const files = [{ filename: 'src/service.ts' }, { filename: 'notes/page.md', previous_filename: 'docs/page.md' }];
  const { options, owners, statuses } = fixture({ files, reviews });
  owners.text = 'src/ @n8n-io/platform required';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: any reviewer without !required for 1 other file');
});

test('a !required approval does not cover test files of a required owner', async () => {
  const reviews = [{ user: { login: 'alice' }, state: 'APPROVED', body: '!required' }];
  const { options, statuses } = fixture({ files: [{ filename: 'src/service.ts' }, { filename: 'src/service.test.ts' }], reviews });
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: any reviewer without !required for 1 other file');
});

test('n8n Release Helper approval overrides required reviews in any repository', async () => {
  for (const repoName of ['n8n-io/n8n', 'n8n-io/other-repo']) {
    const reviews = [{ user: { login: 'n8n-release-helper[bot]' }, state: 'APPROVED' }];
    const { options, statuses } = fixture({ repository: repoName, reviews });
    assert.equal(await runRequiredReviews(options), 'success');
    assert.equal(statuses.at(-1).description, 'Owners check skipped by n8n Release Helper');
  }
});

test('.autoapproveignore blocks n8n Release Helper from overriding OWNERS checks', async () => {
  const reviews = [{ user: { login: 'n8n-release-helper[bot]' }, state: 'APPROVED' }];
  const files = [{ filename: 'docs/SUMMARY.md' }, { filename: 'src/service.ts' }];
  const { options, owners, ignore, statuses, pr } = fixture({
    repository: 'n8n-io/n8n-docs',
    files,
    reviews,
    autoapproveIgnore: '# Protected files\ndocs/SUMMARY.md\n',
  });
  const members = new Set(['docs-admins/alice', 'platform/bob']);
  const request = options.github.request;
  options.github.request = (path, init) => {
    const membership = /\/teams\/([^/]+)\/memberships\/([^/]+)$/.exec(path);
    return membership ? Promise.resolve(members.has(`${membership[1]}/${membership[2]}`) ? { state: 'active' } : null) : request(path, init);
  };
  owners.text = 'src/ @n8n-io/platform required\ndocs/SUMMARY.md @n8n-io/docs-admins required';

  // Touching an ignored file disables the Release Helper override for the entire PR.
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: docs-admins, platform');

  // All original OWNERS rules must be satisfied; Release Helper itself does not count as an approver.
  reviews.push({ user: { login: 'alice' }, state: 'APPROVED' });
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: platform');

  reviews.push({ user: { login: 'bob' }, state: 'APPROVED' });
  assert.equal(await runRequiredReviews(options), 'success');
  assert.equal(statuses.at(-1).description, 'All required owner approvals are present (2 owners)');

  // When changed files do not match .autoapproveignore, Release Helper still overrides.
  reviews.length = 1;
  ignore.text = 'security/\n*.secret\n';
  assert.equal(await runRequiredReviews(options), 'success');
  assert.equal(statuses.at(-1).description, 'Owners check skipped by n8n Release Helper');

  // involved still counts a team member PR author when override is blocked.
  ignore.text = 'docs/**\n';
  owners.text = 'docs/SUMMARY.md @n8n-io/docs-admins involved';
  pr.user = { login: 'alice' };
  assert.equal(await runRequiredReviews(options), 'success');
  assert.equal(statuses.at(-1).description, 'All required owner approvals are present (1 owner)');
});

test('.autoapproveignore is only fetched and validated when n8n Release Helper has approved', async () => {
  const reviews = [{ user: { login: 'alice' }, state: 'APPROVED' }];
  const { options, calls } = fixture({ reviews });
  const request = options.github.request;
  options.github.request = (path, init) =>
    path.includes('/contents/.autoapproveignore') ? Promise.resolve({ type: 'dir' }) : request(path, init);

  assert.equal(await runRequiredReviews(options), 'success');
  assert.equal(calls.filter(path => path.endsWith('/contents/.autoapproveignore')).length, 0);

  reviews.push({ user: { login: 'n8n-release-helper[bot]' }, state: 'APPROVED' });
  await assert.rejects(runRequiredReviews(options), /valid \.autoapproveignore/);
});

test('.autoapproveignore blocks n8n Release Helper when a rename touches a matching path', async () => {
  const reviews = [{ user: { login: 'n8n-release-helper[bot]' }, state: 'APPROVED' }];
  const files = [{ filename: 'docs/OTHER.md', previous_filename: 'docs/SUMMARY.md' }];
  const { options, owners, statuses } = fixture({
    repository: 'n8n-io/n8n-docs',
    files,
    reviews,
    autoapproveIgnore: 'docs/SUMMARY.md\n',
  });
  owners.text = 'docs/SUMMARY.md @n8n-io/docs-admins required';
  assert.equal(await runRequiredReviews(options), 'pending');
  assert.equal(statuses.at(-1).description, 'Waiting for approval from: docs-admins');
});

test('matchesAutoapproveIgnore supports globs, bracket classes, directories, dotfiles, comments, and negation', () => {
  const content = [
    '# comment',
    '',
    'docs/',
    '!docs/public/**',
    '*.lock',
    '.github/workflows/[Rr]elease.yml',
    'scripts/*.[jt]s',
    'flags/[!a-z].txt',
    'literal[1.txt',
    '/root-only.txt',
    'packages/*/config.json',
  ].join('\n');

  assert.equal(matchesAutoapproveIgnore([{ filename: 'docs/guide.md' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'docs/nested/page.md' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'docs/public/intro.md' }], content), false);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'docs-extra/guide.md' }], content), false);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'pnpm.lock' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'packages/cli/yarn.lock' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: '.github/workflows/release.yml' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: '.github/workflows/Release.yml' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: '.github/workflows/xrelease.yml' }], content), false);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'scripts/run.ts' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'scripts/run.js' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'scripts/run.py' }], content), false);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'flags/1.txt' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'flags/a.txt' }], content), false);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'flags/nested/1.txt' }], content), false);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'literal[1.txt' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'root-only.txt' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'nested/root-only.txt' }], content), false);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'packages/cli/config.json' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'packages/a/b/config.json' }], content), false);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'src/index.ts' }], content), false);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'src/index.ts', previous_filename: 'docs/old.md' }], content), true);
  assert.equal(matchesAutoapproveIgnore([{ filename: 'src/index.ts' }], '# only comments\n\n'), false);

  assert.throws(() => matchesAutoapproveIgnore([], './security/\n'), /Unsupported \.autoapproveignore pattern/);
  assert.throws(() => matchesAutoapproveIgnore([], '!./security/\n'), /Unsupported \.autoapproveignore pattern/);
  assert.throws(() => matchesAutoapproveIgnore([], '[z-a].txt\n'), /Invalid \.autoapproveignore pattern/);
});

test('the latest approval of each reviewer decides whether it is !required', () => {
  const at = minute => `2026-01-01T00:0${minute}:00Z`;
  assert.deepEqual(collectApprovers([
    { user: { login: 'alice' }, state: 'APPROVED', body: 'All good', submitted_at: at(2) },
    { user: { login: 'Alice' }, state: 'APPROVED', body: '!required', submitted_at: at(1) },
    { user: { login: 'bob' }, state: 'APPROVED', body: 'LGTM', submitted_at: at(1) },
    { user: { login: 'bob' }, state: 'APPROVED', body: 'Only my part.\n!REQUIRED', submitted_at: at(2) },
    { user: { login: 'carol' }, state: 'APPROVED', body: 'see !required-reviews and x!required', submitted_at: at(1) },
    { user: { login: 'dave' }, state: 'APPROVED', body: null, submitted_at: at(1) },
    { user: { login: 'erin' }, state: 'APPROVED', body: 'Owned files only (!required).', submitted_at: at(1) },
    { user: { login: 'frank' }, state: 'APPROVED', body: 'LGTM !required.', submitted_at: at(1) },
  ]), [
    { login: 'alice', requiredOnly: false },
    { login: 'bob', requiredOnly: true },
    { login: 'carol', requiredOnly: false },
    { login: 'dave', requiredOnly: false },
    { login: 'erin', requiredOnly: true },
    { login: 'frank', requiredOnly: true },
  ]);
});
