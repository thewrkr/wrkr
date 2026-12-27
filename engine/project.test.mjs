// What wrkr reads of a project is the project's: a link the project brings does not lead to a file of the person who
// runs wrkr. Folder links work everywhere (a junction on Windows); a file link Windows may refuse, then that test says so.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { filesForAI, newFiles, ofProject, ownPlace, projectFile, readOwn, readProject, writeProject } from './project.js';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

function place({ git = true } = {}) {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-read-')); made.push(top);
  const write = (f, t) => { mkdirSync(dirname(join(top, f)), { recursive: true }); writeFileSync(join(top, f), t); };
  write('home/key.txt', 'secret'); write('project/src/a.js', 'code'); write('project/kept/key.txt', 'secret'); write('project/.env', 'secret'); write('project/.gitignore', '.env\nkept/\nnode_modules/\n');
  const root = join(top, 'project');
  if (git) for (const a of [['init', '-q'], ['add', '-A']]) assert.equal(spawnSync('git', a, { cwd: root }).status, 0);
  const link = (to, at) => { mkdirSync(dirname(join(root, at)), { recursive: true }); symlinkSync(join(top, to), join(root, at), 'junction'); };
  return { top, root, write, link };
}

test('a link may lead anywhere in the project, not out of it', () => {
  for (const git of [true, false]) {
    const p = place({ git });
    p.link('project/src', 'inner'); p.link('home', 'outer'); p.link('home', 'src/deep/outer');
    assert.equal(readProject(p.root, 'inner/a.js'), 'code');
    assert.equal(readProject(join(p.root, 'inner'), 'a.js'), 'code');
    for (const f of ['outer/key.txt', 'src/deep/outer/key.txt', '../home/key.txt', join(p.top, 'home', 'key.txt'), 'outer']) assert.equal(projectFile(p.root, f), null, f);
    assert.throws(() => readProject(p.root, 'outer/key.txt'), /cannot be read/);
    assert.throws(() => readProject(p.root, 'not-there.js'), /cannot be read/);
  }
});
test('nor to what git ignores or keeps for itself; a link git ignores was made here', () => {
  const p = place();
  p.link('project/kept', 'mine'); p.link('project/.git', 'conf');
  assert.equal(projectFile(p.root, 'mine/key.txt'), null);
  assert.equal(projectFile(p.root, 'conf/config'), null);
  assert.equal(readProject(p.root, '.env'), 'secret', 'without a link it is read as before');
  p.write('project/node_modules/.store/x/index.js', 'x'); p.link('project/node_modules/.store/x', 'node_modules/x');
  assert.equal(readProject(p.root, 'node_modules/x/index.js'), 'x');
  p.link('project/node_modules/x', 'src/x');
  assert.equal(projectFile(p.root, 'src/x/index.js'), null, 'a link of the project to one made here');
});
test('nor behind a link made here: each link on the way is asked about', () => {
  const p = place();
  p.write('project/packages/foo/a.js', 'code'); p.link('project/kept', 'packages/foo/conf'); // the project's, to a folder git ignores
  assert.equal(spawnSync('git', ['add', 'packages/foo/a.js'], { cwd: p.root }).status, 0);
  p.link('project/packages/foo', 'node_modules/foo'); // a workspace, as npm links it
  p.link('project/packages/foo', '../home/foo'); p.link('home/foo', 'node_modules/bar'); // and by way of a folder of the user's (npm link)
  for (const at of ['node_modules/foo', 'node_modules/bar']) {
    assert.equal(readProject(p.root, `${at}/a.js`), 'code');
    assert.equal(projectFile(p.root, `${at}/conf/key.txt`), null, at);
  }
});
test('an AI gets by name only what git has', () => {
  const p = place(), { file, read } = filesForAI(p.root);
  p.write('project/src/.env', 'secret');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: join(p.root, 'kept') }).status, 0); // a repository of its own, which this one ignores
  for (const f of ['src/a.js', './src/a.js', 'src/../src/a.js', join(p.root, 'src', 'a.js')]) assert.equal(read(f), 'code', f);
  for (const f of ['.env', './.env', '.ENV', 'src/../.env', 'src/.env', 'SRC/.env', join(p.root, '.env'), 'kept/key.txt', '.git/config', '../home/key.txt', 'not-there.js', ...(process.platform === 'win32' ? ['.env.', '.env::$DATA', 'src\\..\\.env'] : [])]) {
    assert.equal(file(f), null, f); assert.throws(() => read(f), /cannot be read/, f);
  }
  assert.ok(file('src') && file('.'), 'a folder, to search in'); assert.equal(file('kept'), null);
  assert.equal(filesForAI(join(p.root, 'src')).read('a.js'), 'code'); assert.equal(filesForAI(join(p.root, 'src')).file('../.env'), null);
  renameSync(join(p.root, 'src'), join(p.root, 'moved')); renameSync(join(p.root, 'moved'), join(p.root, 'SRC')); // a rename of case only: git still says src
  if (existsSync(join(p.root, 'src'))) assert.equal(filesForAI(p.root).read('SRC/a.js'), 'code'); // the disk takes both names for one
  else { assert.throws(() => filesForAI(p.root).read('SRC/a.js'), /is a new file/); assert.throws(() => filesForAI(p.root).read('src/a.js'), /cannot be read: it is not there/); }
  assert.equal(filesForAI(place({ git: false }).root).read('.env'), 'secret', 'without a repository nobody can tell');
});
test('a file git does not have yet is not looked at, and wrkr says so: a pull request can take the .env out of .gitignore', () => {
  const p = place();
  assert.equal(newFiles(p.root), '');
  p.write('project/.wrkr/runs/a.json', 'ours'); p.write('project/wrkr-report/report.json', 'ours');
  assert.equal(newFiles(p.root), '', 'what wrkr writes itself is not counted');
  p.write('project/.gitignore', 'node_modules/\n'); // .env and kept/key.txt are new files now
  assert.equal(newFiles(p.root), '2 new files are not looked at: git add what belongs to the change, never a file with secrets (git status shows which). The rest may stay as it is.');
  assert.equal(newFiles(join(p.root, 'kept')), '1 new file is not looked at: git add what belongs to the change, never a file with secrets (git status shows which). The rest may stay as it is.');
  const { file, isNew, read } = filesForAI(p.root);
  for (const f of ['.env', './.env', 'src/../.env', join(p.root, '.env'), 'kept/key.txt', 'kept']) {
    assert.equal(file(f), null, f); assert.throws(() => read(f), /is a new file and is not looked at: git add it if it belongs to the change, never a file with secrets/, f);
  }
  for (const f of ['src/a.js', '.', 'not-there.js', '../home/key.txt']) assert.equal(isNew(f), '', f);
  p.link('project/kept', 'mine'); assert.equal(projectFile(p.root, 'mine/key.txt'), null, 'nor through a link');
  assert.equal(spawnSync('git', ['add', 'kept/key.txt'], { cwd: p.root }).status, 0);
  assert.equal(filesForAI(p.root).read('kept/key.txt'), 'secret', 'added: the project has it');
  assert.throws(() => read('kept/key.txt'), /not among the files git had here when wrkr began \(ignored, added since/, 'a door that was open before says why not');
});
test('wrkr writes its own files in the project, through no link', () => {
  const p = place();
  writeProject(p.root, '.wrkr/runs/a.json', 'ours');
  assert.equal(readFileSync(join(p.root, '.wrkr', 'runs', 'a.json'), 'utf8'), 'ours');
  p.link('home', '.wrkr/cache'); p.link('project/src', 'report');
  for (const f of ['.wrkr/cache/key.txt', '.wrkr/cache/new/x', 'report/a.js']) assert.throws(() => writeProject(p.root, f, 'ours'), /is a link\. wrkr does not follow one/, f);
  for (const f of ['.wrkr/cache/key.txt', 'report/a.js']) assert.throws(() => readOwn(p.root, f), /is a link/, f); // what lies behind it is no result of ours
  assert.equal(readOwn(p.root, '.wrkr/runs/a.json'), 'ours');
  assert.deepEqual([readFileSync(join(p.top, 'home', 'key.txt'), 'utf8'), readFileSync(join(p.root, 'src', 'a.js'), 'utf8')], ['secret', 'code']);
  writeProject(p.root, join(p.top, 'home', 'report.json'), 'ours'); // a place the user named
  assert.equal(readFileSync(join(p.top, 'home', 'report.json'), 'utf8'), 'ours');
});
test('a link that is a file', (t) => {
  const p = place();
  try { symlinkSync(join('..', 'home', 'key.txt'), join(p.root, 'config.js'), 'file'); } catch (e) { return t.skip(`this system does not let us make a file link (${e.code})`); }
  symlinkSync('.env', join(p.root, 'own.js'), 'file'); symlinkSync(join('src', 'a.js'), join(p.root, 'inner.js'), 'file');
  assert.equal(readFileSync(join(p.root, 'config.js'), 'utf8'), 'secret', 'the link works');
  assert.deepEqual(['config.js', 'own.js'].map((f) => projectFile(p.root, f)), [null, null]);
  assert.equal(readProject(p.root, 'inner.js'), 'code');
  assert.throws(() => writeProject(p.root, 'config.js', 'ours'), /is a link/);
  symlinkSync(join('..', 'home', 'new'), join(p.root, '.wrkr.yml'), 'file'); // to a file that is not there: written, it would be made
  assert.throws(() => ownPlace(p.root, '.wrkr.yml'), /is a link/);
});
test('a project reached through a link is the same project', () => {
  const p = place(), other = join(p.top, 'other');
  symlinkSync(p.root, other, 'junction');
  p.link('home', 'outer'); p.link('project/kept', 'mine'); p.link('project/src', 'inner'); p.link('home', '.wrkr');
  for (const [root, at] of [[other, other], [other, p.root], [p.root, other], [join(other, 'src'), p.root]]) {
    assert.equal(projectFile(root, join(at, 'outer', 'key.txt')), null); assert.equal(projectFile(root, join(at, 'mine', 'key.txt')), null);
    assert.equal(readProject(root, join(at, 'inner', 'a.js')), 'code');
  }
  assert.throws(() => ownPlace(p.root, join(other, '.wrkr', 'x')), /is a link/); assert.throws(() => ownPlace(other, join(p.root, '.wrkr', 'x')), /is a link/);
  assert.equal(readProject(other, join(p.root, '.env')), 'secret', 'no link in the project on the way');
  for (const [dir, root] of [[p.root, other], [other, p.root]]) assert.equal(ofProject(join(dir, 'src'), 'a.js', root), true);
});
test('git may spell a name another way, where the disk does not tell them apart', (t) => {
  const p = place();
  renameSync(join(p.root, 'src'), join(p.root, 'moved')); renameSync(join(p.root, 'moved'), join(p.root, 'SRC')); // git still says src
  p.link('project/SRC', 'inner');
  const one = existsSync(join(p.root, 'src'));
  if (!one) { assert.equal(projectFile(p.root, 'inner/a.js'), null, 'two names here: git does not have SRC yet'); assert.equal(spawnSync('git', ['add', '-A'], { cwd: p.root }).status, 0); }
  assert.equal(readProject(p.root, 'inner/a.js'), 'code');
  if (one) return t.diagnostic('one file here: .ENV is .env');
  symlinkSync('.env', join(p.root, '.ENV'), 'file'); // git has the link .ENV, and ignores the file .env
  assert.equal(spawnSync('git', ['add', '.ENV'], { cwd: p.root }).status, 0);
  assert.equal(projectFile(p.root, '.ENV'), null);
});
