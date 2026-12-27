// Zero-config start: `npx thewrkr` with no arguments looks at the folder it runs in (git repo,
// app framework, a built site, settings, keys, the review and security tools) and says what to
// do next in plain words. `npx thewrkr init` writes an optional .wrkr.yml and a GitHub Actions
// workflow. Nothing here runs a check or sends anything anywhere.
import { parseRemote } from './githost/index.js';
import { ciFileFor } from './ci-templates.js';
import { existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from '#config';
import { ensureWrkrIgnore } from './trust.js';
import { ownPlace, readProject, which, writeProject } from '../engine/project.js';

// .wrkr.yml through @thewrkr/config (a real YAML parser: indentation counts, so a section's
// fail_on never leaks into another's). readConfig keeps the old flat shape for the callers that
// use it; wrkrConfig(root) is the whole version 1 config with defaults.
export const CONFIG_KEYS = ['url', 'app', 'pages', 'fail_on', 'mode'];

export function wrkrConfig(root) { return loadConfig(root); }

export function readConfig(root) {
  const { file, config: c } = loadConfig(root);
  if (!file) return {};
  const out = {
    url: c.accessibility?.urls?.find((u) => /^https?:/i.test(u)) ?? c.agent_readiness?.url,
    app: c.accessibility?.app,
    pages: c.accessibility?.pages != null ? String(c.accessibility.pages) : undefined,
    fail_on: { never: 'none', fail: 'fail', review: 'review', critical: 'fail', serious: 'fail', moderate: 'review', minor: 'review' }[c.accessibility?.fail_on],
    mode: c.where,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined && v !== ''));
}

export function gitRoot(dir) {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d;
    if (dirname(d) === d) return null;
  }
}

const FRAMEWORKS = [
  ['next', 'Next.js', 3000], ['nuxt', 'Nuxt', 3000], ['@sveltejs/kit', 'SvelteKit', 5173], ['@angular/core', 'Angular', 4200],
  ['astro', 'Astro', 4321], ['@remix-run/react', 'Remix', 5173], ['gatsby', 'Gatsby', 8000], ['vite', 'Vite', 5173],
  ['react-scripts', 'Create React App', 3000], ['vue', 'Vue', 5173], ['svelte', 'Svelte', 5173], ['react', 'React', 3000],
];

export function detect(root, { env = process.env, findBin = which } = {}) {
  const git = gitRoot(root);
  let remote = null;
  if (git) {
    const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: git, encoding: 'utf8' });
    if (r.status === 0) remote = r.stdout.trim() || null;
  }
  let pkg = null;
  try { pkg = JSON.parse(readProject(root, 'package.json')); } catch { /* not a node project */ }
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const fw = FRAMEWORKS.find(([d]) => deps[d]);
  const built = ['dist', 'build', 'out', '_site', 'public', 'www', '.'].find((d) => existsSync(join(root, d, 'index.html'))) ?? null;
  const config = readConfig(root);
  return {
    root,
    git: git && { root: git, remote, github: !!remote && /github\.com[:/]/.test(remote), host: parseRemote(remote)?.kind ?? null },
    app: pkg ? { name: pkg.name ?? basename(root), framework: fw?.[1] ?? null, devPort: fw?.[2] ?? null, dev: pkg.scripts?.dev ? 'npm run dev' : pkg.scripts?.start ? 'npm start' : null, build: pkg.scripts?.build ? 'npm run build' : null } : null,
    built: built && (built === '.' ? root : join(root, built)),
    config,
    workflow: existsSync(join(git ?? root, '.github', 'workflows', 'wrkr.yml')),
    cloud: !!env.WRKR_API_KEY,
    aiKey: !!(env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY),
    review: !!(env.WRKR_REVIEW_BIN || findBin('wrkr-review')),
    security: !!(env.WRKR_SECURITY_BIN || findBin('wrkr-security')),
  };
}

// What to do next, in plain words.
export function nextSteps(f) {
  const L = ['the wrkr: code review, test & verify, security, accessibility and agent readiness, for people and AI agents', ''];
  const where = f.git ? `a git repository${f.git.remote ? ` (${f.git.remote})` : ''}` : 'a folder that is not a git repository';
  L.push(`Here: ${f.app ? `${f.app.framework ? `a ${f.app.framework} app` : 'a Node project'}, ${f.app.name}, in ` : ''}${where}.`);
  const url = f.config.url ?? (f.app?.devPort ? `http://localhost:${f.app.devPort}` : null);
  L.push('', 'Try now');
  if (f.config.url) L.push(`  npx thewrkr scan ${f.config.url}          accessibility (WCAG 2.2), with evidence`);
  else if (f.built) L.push(`  npx thewrkr fix ${f.root === process.cwd() ? '.' : f.root}                      find accessibility defects in the built site and prove fixes`);
  if (url && !f.config.url) L.push(`  ${f.app?.dev ? `${f.app.dev}, then ` : ''}npx thewrkr scan ${url}   accessibility (WCAG 2.2), with evidence`);
  if (!url && !f.built) L.push('  npx thewrkr scan https://your-site.example     accessibility (WCAG 2.2), with evidence');
  L.push(`  npx thewrkr agent ${url ?? 'https://your-site.example'}   can AI agents find, read and use it?`);
  L.push('', 'Use it from your AI coding agent (MCP)');
  L.push('  Claude Code:  claude mcp add wrkr -- npx -y thewrkr mcp');
  L.push('  Cursor, VS Code and others: see "MCP" in the README (npx -y thewrkr mcp, over stdio)');
  L.push('', 'Code review and security');
  L.push(f.review && f.security ? '  ready: wrkr-review and wrkr-security are installed (review_change, scan_security)'
    : `  ${[!f.review && 'wrkr-review', !f.security && 'wrkr-security'].filter(Boolean).join(' and ')} not found: install: https://github.com/thewrkr/wrkr#code-review-and-security, or run them in the wrkr Cloud (below)`);
  L.push('', 'Cloud');
  L.push(f.cloud ? '  WRKR_API_KEY is set: tools can run in the wrkr Cloud (history kept; test & verify runs there)'
    : '  set WRKR_API_KEY to run any check in the wrkr Cloud (history kept, cheaper than your own runner; test & verify runs there)');
  L.push(f.aiKey ? '  your own AI key is set: fixes written by the model run locally (BYOK)' : '  fixes by the model: set ANTHROPIC_API_KEY (your own key) or use the Cloud');
  L.push('', 'Set up');
  if (!f.workflow && f.git) L.push('  npx thewrkr init       writes .wrkr.yml (optional settings) and .github/workflows/wrkr.yml (checks on every pull request)');
  else if (f.workflow) L.push('  .github/workflows/wrkr.yml is in place: pull requests are checked');
  else L.push('  git init, then npx thewrkr init   to check every pull request');
  L.push('', 'All commands: npx thewrkr --help');
  return L.join('\n');
}

// An address the project names goes into files that CI runs: in a workflow, ${{ ... }} is replaced also inside quotes, by a secret too.
const asValue = (url) => url.replace(/[{}]/g, encodeURIComponent);

export function wrkrYml(f) {
  // A localhost address means nothing in CI or on a teammate's laptop: write a path (resolved against the preview) and no URL for agent readiness.
  const given = asValue(f.config.url && !/localhost|127\.0\.0\.1|\[::1\]/.test(f.config.url) ? f.config.url : '');
  const web = !!(f.config.url || f.app?.devPort);
  const url = given;
  const app = f.built ? (basename(f.built) === basename(f.root) ? '.' : basename(f.built)) : '';
  return `# yaml-language-server: $schema=https://thewrkr.com/schema/wrkr-v1.json
# The wrkr's settings for this project. Every key is optional; delete what you don't need.
# Reference: https://thewrkr.com/docs/config  (\`wrkr config check\` checks this file)
version: 1
ai:
  source: auto        # auto | agent | key | endpoint | credits | none (local runs; see \`wrkr ai\`)
pr:
  comments: inline    # inline | summary | off
  max_inline: 10
  block_on: [review, security]
review:
  enabled: true
  fail_on: high       # info | low | medium | high | critical | never
security:
  enabled: true
  fail_on: high
accessibility:
  enabled: ${url || app || web ? 'true' : 'false'}
${url ? `  urls: [${JSON.stringify(url)}]\n` : web ? '  urls: ["/"]     # a path: checked on the pull request\'s preview deployment (or pass --url)\n' : ''}${app && !url && !web ? `  app: ${JSON.stringify(app)}\n` : ''}  fail_on: serious
agent_readiness:
  enabled: ${url || web ? 'true' : 'false'}
${url ? `  url: ${JSON.stringify(url)}\n` : ''}sync: true            # upload results to your org's history when logged in (\`wrkr login\`)
`;
}

export function workflowYml(f) {
  const url = asValue(f.config.url && !/localhost|127\.0\.0\.1/.test(f.config.url) ? f.config.url : '');
  return `# The wrkr on every pull request: code review, security, accessibility, agent readiness.
# One check named "the wrkr", one summary comment, at most 10 inline comments. Settings: .wrkr.yml.
# Written by \`npx thewrkr init\`; edit freely. https://github.com/thewrkr/wrkr
name: wrkr
on:
  pull_request:

permissions:
  contents: read
  checks: write            # the check "the wrkr"
  pull-requests: write     # the summary and inline comments
  deployments: read        # the preview deployment (Vercel, Netlify …) for page checks
  statuses: read           # previews posted as commit statuses

jobs:
  wrkr:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: thewrkr/wrkr@v1
        with:
          # A preview deployment URL, for accessibility and agent readiness (optional).
          url: ${url ? JSON.stringify(url) : "''"}
          # Code review AI: your own key, an endpoint (ai-url), or the wrkr credits (api-key). Optional.
          anthropic-api-key: \${{ secrets.ANTHROPIC_API_KEY }}
          api-key: \${{ secrets.WRKR_API_KEY }}
          # true: keep the results in your org's history in the wrkr Cloud (needs api-key).
          upload: false
`;
}

function defaultBranch(f) {
  if (!f.git) return 'main';
  const r = spawnSync('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: f.git.root, encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim().replace(/^origin\//, '') : 'main';
}

// Writes the files that are not there yet (or all, with force). Returns what was written and skipped.
export function init(root, { force = false, facts = detect(root) } = {}) {
  const base = facts.git?.root ?? root;
  // GitHub (or an unknown remote) gets the Action workflow; other hosts get their own CI file
  const host = facts.git?.host;
  const other = host && host !== 'github' ? ciFileFor(host, { exists: (f) => existsSync(join(base, f)) }) : null;
  const ci = other ? [join(base, ...other.path.split('/')), other.text] : [join(base, '.github', 'workflows', 'wrkr.yml'), workflowYml(facts)];
  const files = [[root, join(root, '.wrkr.yml'), wrkrYml(facts)], [base, ...ci]].map(([top, file, text]) => ({ top, file, text, keep: existsSync(file) && !force }));
  const written = [], skipped = [];
  for (const f of files) if (!f.keep) ownPlace(f.top, f.file); // all or nothing
  ensureWrkrIgnore(root);
  for (const { top, file, text, keep } of files) {
    if (keep) { skipped.push(file); continue; }
    writeProject(top, file, text.replace(/\r?\n/g, '\n'));
    written.push(file);
  }
  return { written, skipped, host: host ?? null, next: other?.next ?? (host === 'bitbucket-server' ? 'Bitbucket Data Center has no built-in CI: run `npx thewrkr pr` from Jenkins or Bamboo (docs/git-hosts/bitbucket.md)' : null) };
}
