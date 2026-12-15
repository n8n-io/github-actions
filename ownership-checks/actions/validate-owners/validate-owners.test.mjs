import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import validate, { runValidateOwners } from '../../scripts/validate-owners.mjs';

function checkout(owners) {
  const root = mkdtempSync(join(tmpdir(), 'owners-'));
  mkdirSync(join(root, 'packages/cli'), { recursive: true });
  writeFileSync(join(root, 'packages/cli/index.ts'), '');
  writeFileSync(join(root, 'OWNERS'), owners);
  return root;
}

test('a valid OWNERS file with aliases, user owners, and no-override has no errors', () => {
  const root = checkout('* @n8n-io/platform\npackages/cli/ @n8n-io/ai required no-override\npackages/cli/index.ts user:@alice involved no-override\n');
  assert.deepEqual(runValidateOwners({ root }), []);
});

test('duplicate patterns, missing paths, and wrong trailing slashes are errors', () => {
  const root = checkout([
    'packages/cli/ @n8n-io/platform', 'packages/cli/ @n8n-io/qa', 'packages/gone/ @n8n-io/qa',
    'packages/cli @n8n-io/qa', 'packages/cli/index.ts/ @n8n-io/qa',
  ].join('\n'));
  assert.deepEqual(runValidateOwners({ root }), [
    'duplicate pattern "packages/cli/" (lines 1 and 2)',
    'pattern "packages/gone/" (line 3) does not exist in the repository',
    'pattern "packages/cli" (line 4) is a directory; add a trailing "/"',
    'pattern "packages/cli/index.ts/" (line 5) is a file; remove the trailing "/"',
  ]);
});

test('a syntax error is reported as one error', () => {
  assert.deepEqual(runValidateOwners({ root: checkout('* @n8n-io') }), ['Invalid OWNERS rule on line 1']);
});

test('a missing OWNERS file is an error', () => {
  assert.equal(runValidateOwners({ root: checkout(''), ownersFile: '.github/OWNERS' }).length, 1);
});

test('the action entry point fails the step for each error', () => {
  const calls = [];
  const core = { error: message => calls.push(['error', message]), setFailed: message => calls.push(['failed', message]), info: () => {} };
  validate({ core }, { ROOT: checkout('* @n8n-io\n') });
  assert.deepEqual(calls, [['error', 'OWNERS is invalid: Invalid OWNERS rule on line 1'], ['failed', 'OWNERS has 1 error']]);
});

test('a symlink to a directory is a file, as Git stores it', () => {
  const root = checkout('packages/link/ @n8n-io/qa\n');
  symlinkSync(join(root, 'packages/cli'), join(root, 'packages/link'));
  assert.deepEqual(runValidateOwners({ root }), ['pattern "packages/link/" (line 1) is a file; remove the trailing "/"']);
});
