// Fix pull requests, commits and dependency upgrades (fix/pr.js): a local bare repository as the
// remote, and a local HTTP server standing in for each git host's REST API. No real host.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fixOne, LABEL } from './code.js';
import { writeFixture } from './code-fixtures.js';
import { openPullRequest, openFixPr, commitToBranch, bumpEdits, dependencyFixes, git } from './pr.js';
import { createHost } from '../cli/githost/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-pr-test-'));
const TOKEN = 'test-token-not-a-secret';

// Every request is recorded; each host's create-PR call answers like the real API.
async function fakeHosts() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      const body = b ? JSON.parse(b) : null;
      calls.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
      const send = (x) => { res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify(x)); };
      if (/\/pulls$/.test(req.url)) return send({ number: 12, html_url: 'http://host/pull/12' });
      if (/merge_requests$/.test(req.url)) return send({ iid: 13, web_url: 'http://host/mr/13' });
      if (/\/pullrequests$/.test(req.url)) return send({ id: 14, links: { html: { href: 'http://host/pr/14' } } });
      if (/pull-requests$/.test(req.url)) return send({ id: 15, links: { self: [{ href: 'http://host/pr/15' }] } });
      if (/pullrequests\?api-version/.test(req.url)) return send({ pullRequestId: 16, repository: { webUrl: 'http://host/_git/r' } });
      if (/\/pulls\/7$/.test(req.url)) return send({ number: 7, title: 't', body: '', base: { sha: 'a', ref: 'main' }, head: { sha: 'b', ref: 'feature' }, html_url: 'x' });
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const u = `http://127.0.0.1:${server.address().port}`;
  return { calls, close: () => server.close(), u };
}

test('a pull request on each of the git hosts: the right API call', async () => {
  const h = await fakeHosts();
  try {
    const hosts = [
      [{ kind: 'github', api: h.u, repo: 'o/r' }, 'POST /repos/o/r/pulls', (b) => b.head === 'wrkr/x' && b.base === 'main', 12],
      [{ kind: 'gitlab', api: `${h.u}/api/v4`, repo: 'g/r' }, 'POST /api/v4/projects/g%2Fr/merge_requests', (b) => b.source_branch === 'wrkr/x' && b.target_branch === 'main', 13],
      [{ kind: 'bitbucket', api: `${h.u}/2.0`, repo: 'w/r' }, 'POST /2.0/repositories/w/r/pullrequests', (b) => b.source.branch.name === 'wrkr/x' && b.destination.branch.name === 'main', 14],
      [{ kind: 'bitbucket-server', server: h.u, repo: 'PRJ/r' }, 'POST /rest/api/1.0/projects/PRJ/repos/r/pull-requests', (b) => b.fromRef.id === 'refs/heads/wrkr/x' && b.toRef.id === 'refs/heads/main', 15],
      [{ kind: 'azure-devops', collection: `${h.u}/org`, repo: 'proj/r', authType: 'basic' }, 'POST /org/proj/_apis/git/repositories/r/pullrequests?api-version=7.0', (b) => b.sourceRefName === 'refs/heads/wrkr/x' && b.targetRefName === 'refs/heads/main', 16],
      [{ kind: 'gitea', server: h.u, repo: 'o/r' }, 'POST /api/v1/repos/o/r/pulls', (b) => b.head === 'wrkr/x' && b.base === 'main', 12],
      [{ kind: 'forgejo', server: h.u, repo: 'o/r' }, 'POST /api/v1/repos/o/r/pulls', (b) => b.head === 'wrkr/x' && b.base === 'main', 12],
    ];
    for (const [d, call, bodyOk, number] of hosts) {
      const host = createHost({ ...d, token: TOKEN });
      const r = await openPullRequest(host, { head: 'wrkr/x', base: 'main', title: 'fix: t', body: 'b' });
      const c = h.calls.at(-1);
      assert.equal(`${c.method} ${c.url}`, call, d.kind);
      assert.ok(bodyOk(c.body), `${d.kind} body ${JSON.stringify(c.body)}`);
      assert.ok(c.auth, `${d.kind} sends its token`);
      assert.equal(r.number, number, d.kind);
      assert.ok(r.url, d.kind);
    }
  } finally { h.close(); }
});

// A repository with a remote (a bare repository on disk) and the off-by-one change on its branch.
function repoWithRemote() {
  const root = tmp();
  const bare = path.join(root, 'remote.git'), dir = path.join(root, 'work');
  git(root, ['init', '-q', '--bare', bare]);
  writeFixture('off-by-one', dir, { git: true });
  git(dir, ['remote', 'add', 'origin', bare]);
  git(dir, ['push', '-q', 'origin', 'main', 'change']);
  return { dir, bare };
}

const model = () => ({
  label: 'scripted', cost: () => 0, close() {},
  async ask() { return { kind: 'patch', explanation: 'Loop to the end.', edits: [{ file: 'src/stats.js', find: 'i < values.length - 1; i++', replace: 'i < values.length; i++' }], test: { file: 'test/wrkr-fix-lastn.test.mjs', content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { lastN } from '../src/stats.js';\ntest('lastN', () => { assert.deepEqual(lastN([1, 2, 3], 2), [2, 3]); });\n" } }; },
});

test('wrkr fix --pr: a branch with the proven fix is pushed and a pull request opened; the working tree is not touched', async () => {
  const { dir, bare } = repoWithRemote();
  const fx = await fixOne({ root: dir, area: 'review', finding: { id: 'review:1', title: 'lastN drops the newest value', file: 'src/stats.js', line: 10 }, model: model() });
  assert.equal(fx.label, LABEL.proven);
  const opened = [];
  const host = { kind: 'github', repo: 'o/r', req: async (m, u, b) => { opened.push({ m, u, b }); return { number: 3, html_url: 'http://host/pull/3' }; } };
  const r = await openFixPr({ dir, fixes: [fx], host, base: 'change' });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.pr.number, 3);
  assert.equal(opened[0].b.base, 'change');
  assert.equal(opened[0].b.head, r.branch);
  assert.match(opened[0].b.body, /Proven: lastN drops the newest value/);
  assert.match(opened[0].b.body, /repro before: failed, as it should/);
  // The branch is on the remote with the fix and its test; the user's checkout is unchanged.
  const remoteFile = git(bare, ['--git-dir=.', 'show', `${r.branch}:src/stats.js`]);
  assert.doesNotMatch(remoteFile, /values\.length - 1/);
  assert.ok(git(bare, ['--git-dir=.', 'show', `${r.branch}:test/wrkr-fix-lastn.test.mjs`]));
  assert.match(fs.readFileSync(path.join(dir, 'src/stats.js'), 'utf8'), /values\.length - 1/);
  assert.equal(git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'change');
  assert.equal(git(dir, ['status', '--porcelain']), '');
  assert.equal(git(dir, ['worktree', 'list']).split('\n').length, 1, 'the temporary worktree is gone');
});

test('@wrkr fix on a pull request: the applied fix is committed on its branch and pushed', async () => {
  const { dir, bare } = repoWithRemote();
  const fx = await fixOne({ root: dir, area: 'review', finding: { id: 'review:1', title: 'lastN drops the newest value', file: 'src/stats.js', line: 10 }, model: model() });
  const { applyFix } = await import('./code.js');
  assert.ok(applyFix(dir, fx).ok);
  const r = commitToBranch(dir, [fx]);
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.pushed, true);
  assert.equal(git(bare, ['--git-dir=.', 'rev-parse', 'change']), r.commit);
  assert.match(git(bare, ['--git-dir=.', 'log', '-1', '--format=%B', 'change']), /fix: lastN drops the newest value[\s\S]*proven; repro before failed, as it should/);
});

test('dependency versions: npm keeps ^ and ~, requirements, Cargo, go.mod; unknown entries are named', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'package.json'), '{\n  "dependencies": { "lodash": "^4.17.15", "minimist": "1.2.0" }\n}\n');
  fs.writeFileSync(path.join(dir, 'requirements.txt'), 'flask==2.0.1\nrequests[socks]==2.25.0\n');
  fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[dependencies]\nhyper = { version = "0.14.1", features = ["full"] }\ntime = "0.1.40"\n');
  fs.writeFileSync(path.join(dir, 'go.mod'), 'module m\n\nrequire (\n\tgolang.org/x/net v0.7.0\n)\n');
  const { edits, skipped } = bumpEdits(dir, [
    { manifest: 'package.json', ecosystem: 'npm', package: 'lodash', version: '4.17.15', fixed_in: '4.17.21' },
    { manifest: 'package.json', ecosystem: 'npm', package: 'minimist', version: '1.2.0', fixed_in: '1.2.6' },
    { manifest: 'requirements.txt', ecosystem: 'PyPI', package: 'requests', version: '2.25.0', fixed_in: '2.31.0' },
    { manifest: 'Cargo.toml', ecosystem: 'crates.io', package: 'hyper', version: '0.14.1', fixed_in: '0.14.10' },
    { manifest: 'Cargo.toml', ecosystem: 'crates.io', package: 'time', version: '0.1.40', fixed_in: '0.2.23' },
    { manifest: 'go.mod', ecosystem: 'Go', package: 'golang.org/x/net', version: '0.7.0', fixed_in: '0.17.0' },
    { manifest: 'package.json', ecosystem: 'npm', package: 'left-pad', version: '1.0.0', fixed_in: '1.3.0' },
  ]);
  assert.deepEqual(edits.map((e) => e.replace), ['"lodash": "^4.17.21"', '"minimist": "1.2.6"', 'requests[socks]==2.31.0', 'hyper = { version = "0.14.10"', 'time = "0.2.23"', '\tgolang.org/x/net v0.17.0']);
  assert.deepEqual(skipped, ['left-pad: its entry in package.json could not be found to edit']);
});

test('dependency upgrades: one fix per ecosystem to the nearest safe version, proven by the re-scan and the tests', async () => {
  const dir = tmp();
  writeFixture('vulnerable-dependency', dir);
  const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  pj.scripts.test = 'node --test';
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pj, null, 2));
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'test', 'a.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  fs.writeFileSync(path.join(dir, 'requirements.txt'), 'requests==2.25.0\n');
  const report = { check: 'security', findings: [
    { id: 's:1', rule: 'vulnerable-dependency', title: 'lodash@4.17.15: GHSA-p6mc-m468-83gw', file: 'package.json', fix: { description: 'Upgrade lodash to 4.17.19 or later.' } },
    { id: 's:2', rule: 'vulnerable-dependency', title: 'lodash@4.17.15: GHSA-35jh-r3h4-6jhm', file: 'package.json', fix: { description: 'Upgrade lodash to 4.17.21 or later.' } },
    { id: 's:3', rule: 'vulnerable-dependency', title: 'requests@2.25.0: GHSA-j8r2-6x86-q33q', file: 'requirements.txt', fix: { description: 'Upgrade requests to 2.31.0 or later.' } },
  ] };
  const scan = async (d) => {
    const findings = [];
    if (/"lodash": "4\.17\.15"/.test(fs.readFileSync(path.join(d, 'package.json'), 'utf8'))) findings.push(report.findings[0], report.findings[1]);
    if (/requests==2\.25\.0/.test(fs.readFileSync(path.join(d, 'requirements.txt'), 'utf8'))) findings.push(report.findings[2]);
    return { findings: findings.map((f) => ({ ...f, dependency: { package: f.title.split('@')[0], advisory: f.title.split(': ')[1] } })) };
  };
  const fixes = await dependencyFixes({ root: dir, report, scan });
  assert.deepEqual(fixes.map((f) => `${f.ecosystem}: ${f.label}`), ['npm: proven', 'PyPI: proven']);
  assert.match(fixes[0].title, /lodash 4\.17\.15 → 4\.17\.21/);
  assert.ok(fixes[0].steps.some((s) => s.name === 'tests' && s.result === 'unchanged or better'), JSON.stringify(fixes[0].steps));
  assert.match(fixes[0].diff, /^\+.*"lodash": "4\.17\.21"/m);
  assert.match(fixes[1].diff, /^\+requests==2\.31\.0/m);
  assert.equal(spawnSync('git', ['--version']).status, 0);
});
