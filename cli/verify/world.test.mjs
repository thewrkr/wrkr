// Test & verify in a world (world.js), without Docker: the entry, the Docker probe, the runner archive, and how base and
// head answers become findings. The world itself runs end to end in world-e2e.test.mjs (Docker, opt-in).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findDocker, serviceEntry, worldAvailability, tar, verifyInWorld, worldLines, treeAt } from './world.js';
import { makeWorldShop, REGRESSION } from './fixtures/world-shop-repo.mjs';
import { changes } from './git.js';

test('world: the service entry comes from the Dockerfile, or WRKR_VERIFY_ENTRY', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-world-entry-'));
  try {
    assert.equal(serviceEntry(dir, {}), null, 'no Dockerfile, no entry');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22\nCMD ["node", "server.js"]\n');
    assert.equal(serviceEntry(dir, {}), 'server.js');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22\nENTRYPOINT node --enable-source-maps ./dist/main.js\n');
    assert.equal(serviceEntry(dir, {}), 'dist/main.js');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM python:3\nCMD ["python", "-u", "app.py"]\n');
    assert.equal(serviceEntry(dir, {}), 'app.py');
    mkdirSync(join(dir, 'api'), { recursive: true }); writeFileSync(join(dir, 'api', 'main.py'), '');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM python:3\nCMD ["uvicorn", "api.main:app", "--host", "0.0.0.0"]\n');
    assert.equal(serviceEntry(dir, {}), 'api/main.py');
    mkdirSync(join(dir, 'cmd', 'server'), { recursive: true }); writeFileSync(join(dir, 'cmd', 'server', 'main.go'), 'package main\n');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM golang:1.24 AS build\nRUN go build -o /out/server ./cmd/server\nFROM debian\nCOPY --from=build /out/server /server\nCMD ["/server"]\n');
    assert.equal(serviceEntry(dir, {}), 'cmd/server/main.go');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM ruby:3\nCMD ["ruby", "app.rb"]\n');
    assert.equal(serviceEntry(dir, {}), null, 'not a stack the world entry knows yet');
    assert.equal(serviceEntry(dir, { WRKR_VERIFY_ENTRY: 'app.js' }), 'app.js');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('world: Docker is found through WRKR_DOCKER; without an engine, verify says why it ran the screen diff', () => {
  const seen = [];
  const answer = (stdout, status = 0) => (cmd, args) => { seen.push([cmd, ...args].join(' ')); return { status, stdout }; };
  assert.deepEqual(findDocker({ env: { WRKR_DOCKER: 'wsl -d Ubuntu -- docker' }, run: answer('29.9.2\n') }), { cmd: 'wsl', args: ['-d', 'Ubuntu', '--', 'docker'], version: '29.9.2' });
  assert.equal(seen[0], 'wsl -d Ubuntu -- docker version --format {{.Server.Version}}');
  assert.equal(findDocker({ env: {}, run: answer('', 1) }), null);
  assert.equal(findDocker({ env: {}, run: answer('Cannot connect to the Docker daemon') }), null, 'a client without an engine is no Docker');
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-world-avail-'));
  try {
    assert.match(worldAvailability(dir, { env: {}, docker: null }).why, /Docker did not answer/);
    assert.match(worldAvailability(dir, { env: {}, docker: { cmd: 'docker', args: [], version: '29' } }).why, /no Dockerfile/);
    writeFileSync(join(dir, 'Dockerfile'), 'CMD ["node","server.js"]\n');
    assert.deepEqual(worldAvailability(dir, { env: {}, docker: { cmd: 'docker', args: [], version: '29' } }), { ok: true, docker: { cmd: 'docker', args: [], version: '29' }, entry: 'server.js' });
    assert.match(worldAvailability(dir, { env: { WRKR_VERIFY_WORLD: 'off' }, docker: { cmd: 'docker', args: [], version: '29' } }).why, /turned off/);
    // the npm package has no worlds runtime: say so and run the screen diff, never crash on the import
    assert.match(worldAvailability(dir, { env: {}, docker: { cmd: 'docker', args: [], version: '29' }, runtime: () => false }).why, /not part of this install/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('world: the runner archive is a ustar archive, long paths split at a slash', () => {
  const long = `packages/worlds-worker/src/instrumentation/${'deep/'.repeat(14)}file.mjs`;
  const archive = tar([{ name: 'Dockerfile', data: Buffer.from('FROM x\n') }, { name: long, data: Buffer.from('export {};\n') }]);
  assert.equal(archive.length % 512, 0);
  assert.equal(archive.subarray(257, 262).toString(), 'ustar');
  assert.equal(archive.subarray(0, 10).toString(), 'Dockerfile');
  const second = archive.subarray(1024, 1536);
  const name = second.subarray(0, 100).toString().replace(/\0+$/, ''), prefix = second.subarray(345, 500).toString().replace(/\0+$/, '');
  assert.equal(`${prefix}/${name}`, long);
  let sum = 0; for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : second[i];
  assert.equal(parseInt(second.subarray(148, 154).toString(), 8), sum, 'header checksum');
});

test('world: base and head answers in the same world become findings, judged by the AI, with a repro file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-world-run-'));
  try {
    makeWorldShop(dir);
    const change = changes(dir, 'main');
    assert.deepEqual(change.files.map((f) => f.path), ['money.js']);
    const authored = {
      env: {}, outside: [{ authority: 'api.rates.example.com:443', responses: [{ method: 'GET', path: '/v1/rates', status: 200, body: { rate: 0.92 } }] }],
      data: [{ engine: 'postgres', tables: [{ name: 'products', rows: [{ sku: 'MUG-1', name: 'Mug', price_cents: 1250 }] }] }],
      requests: [{ method: 'GET', path: '/products/MUG-1', why: 'the price the change formats' }, { method: 'GET', path: '/products/NOPE', why: 'unknown products still 404' }, { method: 'GET', path: '/products', why: 'the list' }],
    };
    const runs = [];
    const step = (eur) => [{ status: 200, body: { sku: 'MUG-1', name: 'Mug', eur, quote: 'q-1', at: '2026-01-15T09:01:00.000Z' } }, { status: 404, body: { error: 'No such product.' } }, { status: 200, body: { products: [{ sku: 'MUG-1', eur }] } }];
    const cuts = [{ tier: 'process', what: 'clock (wall)', calls: 2, fidelity: 'simulated' }, { tier: 'network', what: 'api.rates.example.com:443', calls: 2, fidelity: 'simulated' }, { tier: 'storage', what: 'postgres 16.15', calls: 3, fidelity: 'calibrated' }];
    const side = (eur) => ({ status: 'passed', agreed: true, instances: 2, steps: step(eur), cuts, gaps: [], seconds: 40 });
    const run = async (docker, args, { input }) => { runs.push({ args, input: JSON.parse(input) }); return { code: 0, stdout: JSON.stringify({ sides: { base: side('11.50'), head: side('€13.59') } }), stderr: '' }; };
    const asked = [];
    const provider = { call: async (req) => { asked.push(req.user); return { data: { verdicts: [{ request: 1, verdict: 'broken', why: 'The price is divided by the rate instead of multiplied: €13.59 instead of €11.50.', file: 'money.js', line: 2 }, { request: 3, verdict: 'broken', why: 'Same wrong conversion in the list.' }] } }; } };
    const availability = { ok: true, docker: { cmd: 'docker', args: [], version: '29.9.2' }, entry: 'server.js' };
    const r = await verifyInWorld({ root: dir, change, provider, availability, authored, run, runner: async () => 'wrkr-worlds-runner:test' });
    assert.equal(r.mode, 'world');
    // The runner got both trees, the entry and the proposal.
    const sent = runs[0].input;
    assert.equal(sent.entry, 'server.js');
    assert.equal(Buffer.from(sent.trees.head.find((f) => f.path === 'money.js').data, 'base64').toString(), REGRESSION);
    assert.match(Buffer.from(sent.trees.base.find((f) => f.path === 'money.js').data, 'base64').toString(), /cents \* rate/);
    assert.ok(runs[0].args.includes('/var/run/docker.sock:/var/run/docker.sock'));
    // Two requests differ; both judged broken; the unchanged 404 is not a finding.
    assert.deepEqual(r.findings.map((f) => [f.rule, f.title]), [['verify/world-regression', 'GET /products/MUG-1 answers differently after the change'], ['verify/world-regression', 'GET /products answers differently after the change']]);
    assert.equal(r.findings[0].file, 'money.js');
    assert.ok(existsSync(r.findings[0].repro));
    assert.equal(JSON.parse(readFileSync(r.findings[0].repro, 'utf8')).expected.body.eur, '11.50');
    assert.match(asked[0], /#1 GET \/products\/MUG-1\n {2}base: 200 .*11\.50.*\n {2}head: 200 .*€13\.59/);
    const lines = worldLines(r.world);
    assert.match(lines[0], /Docker 29\.9\.2; each side ran twice in fresh instances \(base agreed, head agreed\)/);
    assert.ok(lines.some((l) => /Cut outside services: api\.rates\.example\.com:443 \(2 calls\), simulated/.test(l)));
    assert.ok(lines.some((l) => /not a security sandbox/.test(l)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('world: a side whose two runs disagree is said plainly; an intended difference is not a finding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-world-dis-'));
  try {
    makeWorldShop(dir);
    const change = changes(dir, 'main');
    const authored = { env: {}, outside: [], data: [], requests: [{ method: 'GET', path: '/products', why: 'the list' }] };
    writeFileSync(join(dir, '.env'), 'TOKEN=mine\n'); writeFileSync(join(dir, 'Dockerfile'), `${readFileSync(join(dir, 'Dockerfile'), 'utf8')}\n`); // a change not committed, and a file git does not have
    let head;
    const run = async (docker, args, { input }) => (head = JSON.parse(input).trees.head.map((f) => f.path), { code: 0, stdout: JSON.stringify({ sides: {
      base: { status: 'passed', agreed: true, steps: [{ status: 200, body: { eur: '11.50' } }], cuts: [], gaps: [], seconds: 1 },
      head: { status: 'nondeterministic', agreed: false, differences: ['output.steps[0].body.id'], steps: [{ status: 200, body: { eur: '€11.50' } }], cuts: [], gaps: [{ code: 'network-escape', detail: 'tcp 10.0.0.9:5432' }], seconds: 1 } } }), stderr: '' });
    const provider = { call: async () => ({ data: { verdicts: [{ request: 1, verdict: 'intended', why: 'The euro sign is what the change is for.' }] } }) };
    const r = await verifyInWorld({ root: dir, change, provider, availability: { ok: true, docker: { cmd: 'docker', args: [], version: '29' }, entry: 'server.js' }, authored, run, runner: async () => 't' });
    assert.ok(head.includes('Dockerfile') && !head.includes('.env'), 'the world gets what git has');
    assert.equal(r.findings.length, 0);
    assert.ok(r.notes.some((n) => /head's two runs in the same world disagreed \(output\.steps\[0\]\.body\.id\)/.test(n)));
    assert.ok(worldLines(r.world).some((l) => /Gaps: network-escape \(tcp 10\.0\.0\.9:5432\)/.test(l)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('world: the trees sent are the tracked files at each revision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-world-tree-'));
  try {
    const { head } = makeWorldShop(dir);
    const files = treeAt(dir, head).map((f) => f.path).sort();
    assert.deepEqual(files, ['Dockerfile', 'docker-compose.yml', 'knexfile.js', 'migrations/20260101000000_create_products.js', 'money.js', 'package-lock.json', 'package.json', 'server.js']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
