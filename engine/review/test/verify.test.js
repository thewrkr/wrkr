// Execution verify: high and critical findings' repro tests run in a sandbox on head and base; only "fails on head,
// passes on base" is verified. Docker is faked here; nothing runs on this machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { classify, combine, recipe, tar, treeFiles, verifyFindings, detectCommand } from '../src/check/verify.js';

const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-verify-'));
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', type: 'module' }));
  fs.writeFileSync(path.join(dir, 'price.js'), 'export const total = (a, b) => a + b;\n');
  git(dir, 'add', '-A'); git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  const base = git(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'price.js'), 'export const total = (a, b) => a - b;\n');
  git(dir, 'add', '-A'); git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'head');
  return { dir, base, head: git(dir, 'rev-parse', 'HEAD') };
}

test('verify: a run is a verdict only when it reaches an assertion', () => {
  assert.equal(classify({ status: 0, output: 'ok' }).verdict, 'passes');
  assert.equal(classify({ status: 1, output: 'AssertionError: expected 3 to equal -1' }).verdict, 'fails');
  assert.equal(classify({ status: 1, output: "SyntaxError: The requested module './price.js' does not provide an export named 'sum'" }).verdict, 'inconclusive');
  assert.equal(classify({ status: 1, output: 'boom' }).verdict, 'inconclusive');
  assert.equal(classify({ status: null, output: '', timedOut: true }).reason, 'timeout');
});

test('verify: only "fails on head, passes on base" is verified', () => {
  const F = { verdict: 'fails' }, P = { verdict: 'passes' }, I = { verdict: 'inconclusive', reason: 'test did not reach an assertion' };
  assert.equal(combine(F, P).verdict, 'verified');
  assert.equal(combine(F, F).verdict, 'pre-existing');
  assert.equal(combine(F, I).verdict, 'inconclusive');
  assert.equal(combine(P, null).verdict, 'refuted');
  assert.equal(combine(I, null).verdict, 'inconclusive');
});

test('verify: each stack gets an image, its dependency manifests installed before the sources', () => {
  const m = (o) => new Map(Object.entries(o).map(([p, t]) => [p, { mode: '100644', data: Buffer.from(t) }]));
  assert.equal(recipe(m({ 'go.mod': 'module x\n\ngo 1.23\n' })).image, 'golang:1.23-bookworm');
  assert.equal(recipe(m({ 'package.json': '{}' })).image, 'node:22-bookworm');
  assert.equal(recipe(m({ 'requirements.txt': 'flask' })).image, 'python:3.12-bookworm');
  assert.equal(recipe(m({ 'Gemfile': '' })).image, 'ruby:3.3-bookworm');
  assert.equal(recipe(m({ 'README.md': '' })), null);
  assert.equal(recipe(m({ 'package.json': '{}' }), { verify: { image: 'node:20' } }).image, 'node:20');
  assert.equal(detectCommand('.', { has: (p) => p === 'package.json', get: () => JSON.stringify({ devDependencies: { vitest: '1' } }) }), 'npx vitest run {file}');
});

test('verify: the build context is a ustar archive with symlinks and long paths', () => {
  const long = `${'a/'.repeat(60)}file.txt`;
  const t = tar([{ name: 'x', data: Buffer.from('hi'), mode: '100755' }, { name: 'l', link: 'x' }, { name: long, data: Buffer.from('y'), mode: '100644' }]);
  assert.equal(t.length % 512, 0);
  assert.equal(t.subarray(156, 157).toString(), '0');
  assert.equal(t.subarray(100, 107).toString(), '0000755');
  assert.equal(t.subarray(1024 + 156, 1024 + 157).toString(), '2');
  const h = t.subarray(1536, 2048); // x: header + data; l: header only
  assert.equal(`${h.subarray(345, 500).toString().replace(/\0+$/, '')}/${h.subarray(0, 100).toString().replace(/\0+$/, '')}`, long);
});

test('verify: the trees are read from git, and from the working tree for WORKTREE', () => {
  const { dir, base } = repo();
  try {
    assert.equal(treeFiles(dir, base).get('price.js').data.toString(), 'export const total = (a, b) => a + b;\n');
    fs.writeFileSync(path.join(dir, 'new.js'), 'x');
    fs.writeFileSync(path.join(dir, 'price.js'), 'changed');
    const here = treeFiles(dir, 'WORKTREE');
    assert.equal(here.get('price.js').data.toString(), 'changed');
    assert.ok(!here.has('new.js'), 'a file git does not have yet is not looked at');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function fakeDocker(answers) {
  const calls = [];
  const exec = async (docker, args, opts = {}) => {
    calls.push({ args, input: opts.input });
    if (args[0] === 'image') return { status: 1, stdout: '', stderr: 'No such image' };
    if (args[0] === 'build') return { status: 0, stdout: 'sha256:x', stderr: '' };
    if (args[0] === 'run') {
      const tag = args[args.indexOf('sh') - 1];
      return answers(tag, String(opts.input));
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { calls, exec, docker: { cmd: 'docker', args: [], version: '29.9.2' } };
}

test('verify: high findings run in an offline container on head, then base; medium and low never run', async () => {
  const { dir, base, head } = repo();
  try {
    const repro = (code) => ({ path: 'test/repro.test.js', code, test_name: 't' });
    const findings = [
      { severity: 'high', title: 'subtracts', repro: repro('A') },          // fails on head, passes on base
      { severity: 'critical', title: 'false alarm', repro: repro('B') },   // passes on head
      { severity: 'high', title: 'old bug', repro: repro('C') },           // fails on both
      { severity: 'high', title: 'new symbol', repro: repro('D') },        // base cannot import it
      { severity: 'medium', title: 'not eligible', repro: repro('E') },
      { severity: 'high', title: 'no repro', repro: null },
    ];
    let headTag = null;
    const fake = fakeDocker((tag, code) => {
      headTag ??= tag;
      const onHead = tag === headTag;
      const fail = { status: 1, stdout: 'AssertionError: expected 3, got -1', stderr: '' }, pass = { status: 0, stdout: 'ok', stderr: '' };
      if (code === 'A') return onHead ? fail : pass;
      if (code === 'B') return pass;
      if (code === 'C') return fail;
      if (code === 'D') return onHead ? fail : { status: 1, stdout: '', stderr: "SyntaxError: does not provide an export named 'sum'" };
      throw new Error(`ran ${code}`);
    });
    const r = await verifyFindings(dir, findings, {}, { base, head, docker: fake.docker, exec: fake.exec });
    assert.deepEqual({ ran: r.ran, verified: r.verified, refuted: r.refuted, pre: r['pre-existing'], inc: r.inconclusive }, { ran: 4, verified: 1, refuted: 1, pre: 1, inc: 1 });
    assert.equal(findings[0].status, 'verified');
    assert.equal(findings[1].drop, true);
    assert.equal(findings[2].verification.verdict, 'pre-existing');
    assert.match(findings[3].verification.reason, /the base could not run it/);
    assert.equal(findings[4].verification, undefined);
    // Two images (head, base), each built once; every test container is offline, capless and bounded.
    assert.equal(fake.calls.filter((c) => c.args[0] === 'build').length, 2);
    for (const c of fake.calls.filter((c) => c.args[0] === 'run')) {
      for (const flag of ['--network none', '--cap-drop ALL', '--memory 2g', '--pids-limit 1024']) assert.ok(c.args.join(' ').includes(flag), flag);
      assert.match(c.args.at(-1), /cat > 'test\/repro\.test\.js' && node --test test\/repro\.test\.js$/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('verify: without Docker nothing runs, and the finding keeps its status', async () => {
  const { dir, base, head } = repo();
  try {
    const f = { severity: 'high', repro: { path: 't.test.js', code: 'x', test_name: 't' } };
    const r = await verifyFindings(dir, [f], {}, { base, head, docker: null });
    assert.equal(r.ran, 0);
    assert.match(r.note, /only in a sandbox/);
    assert.equal(f.status, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
