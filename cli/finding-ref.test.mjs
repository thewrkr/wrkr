// How a person names a finding: the number on the list just shown, or the shortened id it prints.
//   node --test cli/finding-ref.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastList, matchId, rememberList } from './runs.js';
import { ownOutput } from '../engine/project.js';

const findings = [
  { check: 'review', id: 'review:369d5744aa01', tool_id: '369d5744aa01' },
  { check: 'verify', id: 'verify:3d48623bead8', tool_id: '3d48623bead8' },
  { check: 'verify', id: 'verify:3d49000000ff', tool_id: '3d49000000ff' },
];

test('the shortened id a list prints resolves to the one finding it starts', () => {
  assert.deepEqual(matchId(findings, 'review:369d5744'), { id: 'review:369d5744aa01' });
  assert.deepEqual(matchId(findings, 'verify:3d48623be'), { id: 'verify:3d48623bead8' });
  assert.deepEqual(matchId(findings, '369d5744aa01'), { id: 'review:369d5744aa01' }, 'the tool id alone');
  assert.deepEqual(matchId(findings, 'verify:3d4'), { ambiguous: 2 }, 'too short: say so, never guess');
  assert.deepEqual(matchId(findings, 'security:nope'), {});
});

test('numbers follow the list just shown, not every check ever run', () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-list-'));
  assert.equal(lastList(root), null);
  rememberList(root, ['verify:3d48623bead8', 'verify:a4a6fd1e8d5e']);
  assert.deepEqual(lastList(root), ['verify:3d48623bead8', 'verify:a4a6fd1e8d5e']);
  rememberList(root, []);
  assert.equal(lastList(root), null, 'an empty list means nothing to number');
});

test("wrkr's own output is never part of the change verify compares", () => {
  assert.equal(ownOutput('.wrkr/runs/x.json'), true);
  assert.equal(ownOutput('wrkr-report/report.html'), true);
  assert.equal(ownOutput('src/wrkr-report.js'), false);
  assert.equal(ownOutput('server.js'), false);
});
