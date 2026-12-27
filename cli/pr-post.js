// `wrkr pr [report-dir]`: put an accessibility scan on the pull request it ran for, on any git host
// (GitHub, GitLab, Bitbucket Cloud/Data Center, Azure DevOps, Gitea, Forgejo): one summary comment,
// updated in place on every run, and a pass/fail status named "wrkr accessibility".
// The host, repository, PR and token come from the CI variables or the origin remote (cli/githost).
import { existsSync } from 'node:fs';
import { readOwn } from '../engine/project.js';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHost, detectHost, describeHost } from './githost/index.js';

const MARK = 'wrkr-a11y:state';
const STATE_RE = /<!-- wrkr-a11y:state (\{.*?\}) -->|\[\/\/\]: # \(wrkr-a11y:state (\{.*?\})\)/s;
const MAX = 60000; // under every host's comment limit (GitHub 65536, Bitbucket and Azure DevOps larger)

/** Which findings trip fail-on (same rule as the GitHub Action's "Apply fail-on" step). */
export function tripping(report, failOn = 'fail', newOnly = false) {
  if (failOn === 'none') return [];
  return report.findings.filter((f) => (!newOnly || f.delta === 'new' || f.delta === 'regressed') && (failOn === 'review' || f.kind === 'fail'));
}

function what(f) {
  const rule = String(f.rule || '').replace(/^[a-z0-9-]+\//, '').replace(/-/g, ' ');
  const who = [f.role, f.name ? `"${String(f.name).slice(0, 60)}"` : ''].filter(Boolean).join(' ');
  return `${rule}${who ? `: ${who}` : ''}`.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function prSummary(report, { html = true, fixes = '', runUrl = '', failOn = 'fail', newOnly = false, state = { v: 1 } } = {}) {
  const s = report.summary, d = s.delta || {};
  const wcag = report.wcag || {};
  const bad = tripping(report, failOn, newOnly);
  const L = ['## wrkr: accessibility', ''];
  L.push(`**${s.fail} failure${s.fail === 1 ? '' : 's'}, ${s.review} to review** on ${report.pages?.length ?? 0} page${report.pages?.length === 1 ? '' : 's'}.${failOn !== 'none' ? (bad.length ? ` ${bad.length} ${newOnly ? 'new or regressed ' : ''}finding${bad.length === 1 ? '' : 's'} fail this check.` : ' Nothing fails this check.') : ''}`);
  if (d.previousRuns) L.push('', `Since the last run: ${d.new} new, ${d.regressed} regressed, ${d.fixed} fixed, ${d.persisting} still there.`);
  const fails = report.findings.filter((f) => f.kind === 'fail').sort((a, b) => (b.delta === 'new' || b.delta === 'regressed') - (a.delta === 'new' || a.delta === 'regressed'));
  if (fails.length) {
    L.push('', '| | Problem | WCAG | Page |', '|---|---|---|---|');
    for (const f of fails.slice(0, 15)) {
      const sc = (f.sc || []).map((x) => `${x} ${wcag[x]?.handle ?? ''}`.trim()).join(', ') || 'best practice';
      L.push(`| ${f.delta === 'new' ? 'New' : f.delta === 'regressed' ? 'Back' : ''} | ${what(f)} | ${sc} | \`${f.evidence?.page ?? f.occurrences?.[0]?.page ?? ''}\` |`);
    }
    if (fails.length > 15) L.push('', `…and ${fails.length - 15} more in the full report.`);
  }
  const rows = (s.byCriterion || []).filter((c) => c.fail || c.review);
  if (rows.length) {
    const head = html ? ['<details><summary><b>By WCAG criterion</b></summary>', ''] : ['### By WCAG criterion', ''];
    L.push('', ...head, '| Criterion | Level | Failures | To review |', '|---|---|---|---|');
    for (const c of rows) L.push(`| ${c.sc} ${wcag[c.sc]?.handle ?? 'best practice'} | ${wcag[c.sc]?.level ?? '-'} | ${c.fail} | ${c.review} |`);
    if (html) L.push('', '</details>');
  }
  if (fixes) L.push('', '### Fixes', '', fixes.trim());
  L.push('', `${html ? '<sub>' : '*'}The full report with screenshots and evidence is in this build's artifacts${runUrl ? ` ([build](${runUrl}))` : ''}. "To review" items need a person to look; they never fail the check unless fail-on is review.${html ? '</sub>' : '*'}`);
  L.push(html ? `<!-- ${MARK} ${JSON.stringify(state)} -->` : `[//]: # (${MARK} ${JSON.stringify(state)})`);
  let md = L.join('\n');
  if (md.length > MAX) md = md.slice(0, MAX - 400) + '\n\n…cut to fit the comment limit; see the full report.\n' + L[L.length - 1];
  return md;
}

function runUrl(env) {
  if (env.GITHUB_RUN_ID && env.GITHUB_SERVER_URL) return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  if (env.CI_JOB_URL) return env.CI_JOB_URL;
  if (env.BITBUCKET_BUILD_NUMBER && env.BITBUCKET_GIT_HTTP_ORIGIN) return `${env.BITBUCKET_GIT_HTTP_ORIGIN}/pipelines/results/${env.BITBUCKET_BUILD_NUMBER}`;
  if (env.SYSTEM_COLLECTIONURI && env.BUILD_BUILDID) return `${env.SYSTEM_COLLECTIONURI}${encodeURIComponent(env.SYSTEM_TEAMPROJECT || '')}/_build/results?buildId=${env.BUILD_BUILDID}`;
  return '';
}

/**
 * Post (or update) the summary and set the status. Returns the exit code: 1 when fail-on trips.
 * opts: { dir, failOn, newOnly, fixes (dir), host, pr }; deps: { env, remoteUrl, log, host (adapter, for tests) }
 */
export async function postToPr(opts = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((m) => console.log(m));
  const dir = resolve(opts.dir ?? 'wrkr-report');
  const report = JSON.parse(readOwn(process.cwd(), join(dir, 'report.json')));
  const failOn = opts.failOn ?? 'fail', newOnly = !!opts.newOnly;
  let host = deps.host, number = opts.pr ? Number(opts.pr) : null;
  if (!host) {
    let remoteUrl = deps.remoteUrl;
    if (remoteUrl === undefined) { const r = spawnSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }); remoteUrl = r.status === 0 ? r.stdout.trim() : null; }
    const d = detectHost(opts.host ? { ...env, WRKR_GIT_HOST: opts.host } : env, { remoteUrl, pr: opts.pr });
    log(`wrkr: ${describeHost(d)}`);
    if (!d?.number) { log('wrkr: not a pull request build (no PR number); nothing posted'); return tripping(report, failOn, newOnly).length ? 1 : 0; }
    host = createHost(d); number = d.number;
  }
  const fixDir = opts.fixes ? resolve(opts.fixes) : null;
  let fixes = '';
  if (fixDir) for (const f of ['comment.md', 'FIXES.md']) if (existsSync(join(fixDir, f))) { fixes = readOwn(process.cwd(), join(fixDir, f)); break; }

  const pr = await host.getPr(number);
  const md = prSummary(report, { html: host.flavor.html, fixes, runUrl: runUrl(env), failOn, newOnly, state: { v: 1, sha: pr.headSha } });
  const existing = (await host.summaryComments(number)).find((c) => STATE_RE.test(c.body || ''));
  if (existing) await host.updateSummary(number, existing.id, md, existing);
  else await host.createSummary(number, md);
  const bad = tripping(report, failOn, newOnly);
  const s = report.summary;
  await host.setStatus(number, pr, {
    name: 'wrkr accessibility', key: 'wrkr-accessibility',
    conclusion: bad.length ? 'failure' : (s.fail || s.review ? 'neutral' : 'success'),
    title: `${s.fail} failures, ${s.review} to review${bad.length ? `; ${bad.length} fail this check` : ''}`,
    summary: md, annotations: [],
  });
  log(`wrkr: ${existing ? 'updated' : 'posted'} the accessibility summary on #${number}${bad.length ? `; ${bad.length} finding(s) fail the check` : ''}`);
  return bad.length ? 1 : 0;
}
