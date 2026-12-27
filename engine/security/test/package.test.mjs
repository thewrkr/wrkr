// Row 4.2 of the launch plan: `npx @thewrkr/security --json --diff - < x.diff` works with the prebuilt
// engine (no Rust), prints wrkr.report/v1, and answers the flags the wrkr CLI and its MCP
// scan_security call (`--json --path DIR [--base REF] [--pr N] [--diff -]`).
// The engine tests run when a binary is found (WRKR_SECURITY_BIN, a staged platform package, dist/, PATH).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PLATFORMS, forHost } from "../scripts/platforms.mjs";
import { findBinary, validateReport, scan } from "../lib/index.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(here, "..");
const WRAPPER = path.join(PKG, "bin", "thewrkr-security.mjs");
const readJSON = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const engine = findBinary();
const needsEngine = engine ? false : "no wrkr-security engine here (stage one with packages/security/scripts/stage.mjs or set WRKR_SECURITY_BIN)";

const BASE = {
  "views.py": 'import sqlite3\nfrom flask import Flask, request\n\napp = Flask(__name__)\n\n@app.route("/user2")\ndef user2():\n    conn = sqlite3.connect("app.db")\n    return str(conn.cursor().execute("SELECT * FROM users WHERE name = ?", (request.args.get("name"),)).fetchall())\n',
  "old.py": 'import os\nfrom flask import Flask, request\n\napp = Flask(__name__)\n\n@app.route("/ls")\ndef ls():\n    d = request.args["dir"]\n    return os.popen("ls " + d).read()\n',
};
const HEAD = {
  "views.py": BASE["views.py"] + '\ndef run_query(sql):\n    conn = sqlite3.connect("app.db")\n    return conn.cursor().execute(sql).fetchall()\n\n@app.route("/user")\ndef user():\n    name = request.args.get("name")\n    return str(run_query("SELECT * FROM users WHERE name = \'%s\'" % name))\n',
  "config.py": 'AWS_ACCESS_KEY_ID = "' + "AKIA" + '2E0A8F3B244C9986"\n',
};

function fixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrkr-sec-"));
  const g = (...a) => execFileSync("git", a, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  const write = (files) => { for (const [p, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, p), c); };
  g("init", "-q", "-b", "main"); g("config", "user.email", "t@t"); g("config", "user.name", "t"); g("config", "core.autocrlf", "false");
  write(BASE); g("add", "-A"); g("commit", "-qm", "base");
  g("checkout", "-qb", "feature"); write(HEAD); g("add", "-A"); g("commit", "-qm", "change");
  return { dir, diff: g("diff", "main", "feature") };
}

const wrap = (args, { input = "", cwd, env } = {}) => {
  const r = spawnSync(process.execPath, [WRAPPER, ...args], { cwd, input, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test("one platform package per prebuilt target, all optional dependencies of the same version", () => {
  const main = readJSON(path.join(PKG, "package.json"));
  assert.equal(main.license, "Apache-2.0");
  assert.equal(main.publishConfig.provenance, true);
  assert.deepEqual(PLATFORMS.map((p) => `${p.os}-${p.cpu}`), ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "win32-x64"]);
  for (const p of PLATFORMS) {
    const j = readJSON(path.join(PKG, "platforms", p.dir, "package.json"));
    assert.equal(j.name, p.pkg);
    assert.equal(j.version, main.version, `${p.pkg} version`);
    assert.equal(main.optionalDependencies[p.pkg], main.version);
    assert.deepEqual([j.os, j.cpu], [[p.os], [p.cpu]]);
    assert.equal(j.license, "Apache-2.0");
    assert.ok(fs.existsSync(path.join(PKG, "platforms", p.dir, "LICENSE")));
  }
  assert.ok(main.files.includes("schema") && main.files.includes("lib"));
});

test("the engine is found without Rust when this platform's package is installed", { skip: !forHost() && "no prebuilt package for this platform" }, () => {
  const p = forHost();
  const staged = path.join(PKG, "platforms", p.dir, "bin", p.exe);
  if (!fs.existsSync(staged)) return; // only meaningful once staged; the clean-install test below covers the real install
  assert.ok(engine, "findBinary finds something");
});

test("--json --diff - (stdin): only what the diff adds or touches, as a valid wrkr.report/v1", { skip: needsEngine }, () => {
  const { dir, diff } = fixtureRepo();
  const r = wrap(["--json", "--offline", "--diff", "-"], { input: diff, cwd: dir });
  assert.ok(r.code === 0 || r.code === 1, r.err);
  const j = JSON.parse(r.out);
  assert.deepEqual(validateReport(j), []);
  assert.equal(j.check, "security");
  const rules = j.findings.map((f) => `${f.file}:${f.rule}`);
  assert.ok(j.findings.some((f) => f.file === "views.py" && /sql/.test(f.rule) && f.cwe === "CWE-89"), rules.join(", "));
  assert.ok(j.findings.some((f) => f.file === "config.py" && f.category === "secret"), rules.join(", "));
  assert.ok(!j.findings.some((f) => f.file === "old.py"), "an old problem the diff does not touch is not reported");
  assert.ok(j.findings.every((f) => f.id.startsWith("security:")));
  assert.equal(j.details.mode, "diff:stdin");
});

test("the wrkr CLI contract: --json --path DIR --base REF, exit 0 or 1, findings[] with id/severity/title", { skip: needsEngine }, () => {
  const { dir } = fixtureRepo();
  // exactly the argv cli/mcp-tools.js builds
  const r = spawnSync(engine.bin, ["--json", "--path", dir, "--base", "main"], { cwd: dir, input: "", encoding: "utf8", env: { ...process.env } });
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.ok(Array.isArray(data.findings));
  assert.deepEqual(validateReport(data), []);
  assert.equal(data.target.base, "main");
  assert.match(data.target.head, /^[0-9a-f]{40}$/);
  assert.ok(!data.findings.some((f) => f.file === "old.py"));
  for (const f of data.findings) assert.ok(f.id && f.severity && f.title, JSON.stringify(f));
  const whole = JSON.parse(spawnSync(engine.bin, ["--json", "--offline", "--path", dir], { encoding: "utf8", input: "" }).stdout);
  assert.ok(whole.findings.some((f) => f.file === "old.py"), "without a base the whole repo is scanned");
});

test("--pr N: the PR's diff comes from the GitHub API (GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN)", { skip: needsEngine }, async () => {
  const { dir, diff } = fixtureRepo();
  let seen = null;
  const server = http.createServer((req, res) => {
    seen = { url: req.url, auth: req.headers.authorization, accept: req.headers.accept };
    res.writeHead(200, { "content-type": "text/plain" }).end(diff);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const env = { ...process.env, GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_REPOSITORY: "acme/shop", GITHUB_TOKEN: "test-token", GH_TOKEN: "", PATH: path.dirname(process.execPath) + path.delimiter + (process.platform === "win32" ? "C:\\Windows\\System32" : "/usr/bin:/bin") };
    // async: the mock server lives in this process, so the engine must not block its event loop
    const r = await new Promise((resolve) => {
      const p = spawn(engine.bin, ["--json", "--offline", "--path", dir, "--pr", "5"], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.ok(r.status === 0 || r.status === 1, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.deepEqual(validateReport(j), []);
    assert.equal(seen.url, "/repos/acme/shop/pulls/5");
    assert.equal(seen.auth, "Bearer test-token");
    assert.match(seen.accept, /diff/);
    assert.equal(j.target.pr, "5");
    assert.ok(j.findings.some((f) => f.file === "config.py"));
    assert.ok(!j.findings.some((f) => f.file === "old.py"));
  } finally { server.close(); }
});

test("render reads either schema and --format native keeps the engine JSON (AI triage path)", { skip: needsEngine }, () => {
  const { dir, diff } = fixtureRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wrkr-r-"));
  const v1 = path.join(tmp, "v1.json"), nat = path.join(tmp, "native.json");
  spawnSync(engine.bin, ["--json", "--offline", "--path", dir, "--diff", "-", "--output", v1], { input: diff });
  spawnSync(engine.bin, ["--format", "native", "--offline", "--path", dir, "--diff", "-", "--output", nat], { input: diff });
  assert.equal(readJSON(nat).schema, "wrkr.security/v1");
  const back = JSON.parse(spawnSync(engine.bin, ["render", v1, "--format", "native"], { encoding: "utf8" }).stdout);
  const n = readJSON(nat);
  assert.deepEqual(back.findings.map((f) => [f.id, f.rule, f.cwe, f.line, f.end_line, f.fix, f.snippet]), n.findings.map((f) => [f.id, f.rule, f.cwe, f.line, f.end_line, f.fix, f.snippet]));
  const again = JSON.parse(spawnSync(engine.bin, ["render", nat, "--format", "json"], { encoding: "utf8" }).stdout);
  assert.deepEqual(validateReport(again), []);
  // --baseline takes the v1 file: nothing new the second time
  const base2 = JSON.parse(spawnSync(engine.bin, ["--json", "--offline", "--path", dir, "--diff", "-", "--baseline", v1], { input: diff, encoding: "utf8" }).stdout);
  assert.equal(base2.findings.length, 0);
});

test("scan() library: same report from code", { skip: needsEngine }, async () => {
  const { dir, diff } = fixtureRepo();
  const j = await scan({ path: dir, diff, offline: true });
  assert.equal(j.schema, "wrkr.report/v1");
  assert.ok(j.findings.some((f) => f.file === "config.py"));
});

test("sbom: CycloneDX and SPDX through the wrapper, licence policy in the scan", { skip: needsEngine }, () => {
  const app = path.join(PKG, "crate", "tests", "fixtures", "supply");
  const env = { ...process.env, WRKR_DEPSDEV_DIR: path.join(app, "depsdev"), WRKR_OSV_DIR: path.join(app, "osv") };
  const cdx = JSON.parse(execFileSync(process.execPath, [WRAPPER, "sbom", path.join(app, "app")], { env, encoding: "utf8" }));
  assert.equal(cdx.bomFormat, "CycloneDX");
  assert.ok(cdx.components.some((c) => c.purl === "pkg:npm/lodash@4.17.15" && c.licenses[0].license.id === "MIT"));
  const spdx = JSON.parse(execFileSync(process.execPath, [WRAPPER, "sbom", path.join(app, "app"), "--format", "spdx"], { env, encoding: "utf8" }));
  assert.equal(spdx.spdxVersion, "SPDX-2.3");
  const scanOut = spawnSync(process.execPath, [WRAPPER, "--json", "--path", path.join(app, "app"), "--no-code", "--no-secrets"], { env, encoding: "utf8" });
  const rep = JSON.parse(scanOut.stdout);
  assert.deepEqual(validateReport(rep), []);
  const rules = rep.findings.map((f) => f.rule);
  for (const r of ["malicious-package", "typosquat-suspect", "license-denied", "license-warn", "vulnerable-dependency"]) assert.ok(rules.includes(r), r + " in " + rules.join(","));
});

test("bad input: a folder that does not exist, or stdin that is not a diff, exits 2 with a plain reason", { skip: needsEngine }, () => {
  const r = spawnSync(engine.bin, ["--json", "--path", path.join(os.tmpdir(), "no-such-wrkr-dir")], { encoding: "utf8", input: "" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no such folder/);
  const { dir } = fixtureRepo();
  const s = spawnSync(engine.bin, ["--json", "--path", dir, "--diff", "-"], { encoding: "utf8", input: "hello" });
  assert.equal(s.status, 2);
  assert.match(s.stderr, /not a unified diff/);
});

// The real install: pack thewrkr as it ships and this platform's package, install both into an empty project, and run
// `wrkr check --checks security` and the scanner alone there, on the binary that came with it. (@thewrkr/security alone is not published: its JavaScript ships inside thewrkr.)
// Needs the staged binary and the npm registry; WRKR_SKIP_INSTALL_TEST=1 skips it.
const staged = forHost() && fs.existsSync(path.join(PKG, "platforms", forHost().dir, "bin", forHost().exe));
test("clean install from the packed tarballs: wrkr check --checks security works with no Rust", { skip: (!staged && "this platform's binary is not staged") || (process.env.WRKR_SKIP_INSTALL_TEST && "WRKR_SKIP_INSTALL_TEST") , timeout: 600_000 }, () => {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm", sh = process.platform === "win32";
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "wrkr-install-"));
  const pack = (dir) => execFileSync(npm, ["pack", "--silent", "--ignore-scripts", "--pack-destination", work], { cwd: dir, encoding: "utf8", shell: sh }).trim().split(/\r?\n/).pop();
  const mainTgz = pack(path.join(PKG, "..", ".."));
  const platTgz = pack(path.join(PKG, "platforms", forHost().dir));
  const proj = path.join(work, "proj");
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, "package.json"), '{"name":"probe","version":"1.0.0","private":true}');
  const env = { ...process.env, WRKR_CONFIG_DIR: path.join(work, "settings"), PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH };
  delete env.WRKR_SECURITY_BIN;
  execFileSync(npm, ["install", "--no-audit", "--no-fund", "--loglevel=error", path.join(work, platTgz), path.join(work, mainTgz)], { cwd: proj, stdio: "pipe", env, shell: sh });
  const at = path.join(proj, "node_modules", "thewrkr"), own = path.join(fs.realpathSync(proj), "node_modules", "@thewrkr", forHost().dir);
  const found = execFileSync(process.execPath, ["--input-type=module", "-e", `import { findBinary } from ${JSON.stringify(pathToFileURL(path.join(at, "engine", "security", "lib", "binary.mjs")).href)}; process.stdout.write(findBinary().bin)`], { cwd: proj, encoding: "utf8", env });
  assert.ok(fs.realpathSync(found).startsWith(own + path.sep), `the binary is ${found}`);
  const { dir, diff } = fixtureRepo();
  const alone = spawnSync(process.execPath, [path.join(at, "engine", "security", "bin", "thewrkr-security.mjs"), "--json", "--offline", "--path", dir, "--diff", "-"], { cwd: proj, input: diff, encoding: "utf8", env });
  assert.ok(alone.status === 0 || alone.status === 1, alone.stderr);
  assert.deepEqual(validateReport(JSON.parse(alone.stdout)), []);
  assert.ok(JSON.parse(alone.stdout).findings.some((f) => f.file === "config.py"));
  const r = spawnSync(process.execPath, [path.join(at, "cli", "wrkr.js"), "check", "--checks", "security", "--ai", "none", "--json"], { cwd: dir, encoding: "utf8", env });
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  const { runs } = JSON.parse(r.stdout), j = runs[0];
  assert.deepEqual(runs.map((x) => x.check), ["security"]);
  assert.deepEqual(validateReport(j), []);
  assert.equal(j.summary.status, "fail", j.summary.note);
  assert.ok(j.findings.some((f) => f.file === "config.py"));
});
