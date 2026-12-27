// Review one pull/merge request on any git host (see githost/index.js for the adapters):
//   - findings as line comments, with a suggested fix in the host's own form where it has one
//   - one summary comment, updated in place on every run (state rides along in a hidden marker)
//   - a pass/fail status: GitHub check run, GitLab commit status, Bitbucket build status + Code Insights,
//     Azure DevOps PR status, Gitea/Forgejo commit status
//   - on new pushes, only lines changed since the last reviewed commit are reviewed again
import fs from 'node:fs';
import { writeProject } from '../../../project.js';
import { review } from '../core/review.js';
import { loadConfig } from '../config/config.js';
import { commentBody, summaryMarkdown, toSarif } from '../report/output.js';
import { parseDiff } from '../source/diff.js';
import { diffText, git, revParse } from '../source/git.js';
import { hasKey } from '../model/llm.js';
import { createHost, detectHost, describeHost } from '../githost/index.js';

// <!-- wrkr-review:state {...} -->  or, where HTML shows as text,  [//]: # (wrkr-review:state {...})
export const STATE_RE = /<!-- wrkr-review:state (\{.*?\}) -->|\[\/\/\]: # \(wrkr-review:state (\{.*?\})\)/s;
const FP_RE = /wrkr:fp=([0-9a-f]+)/;
const SEV = { none: 99, critical: 4, high: 3, medium: 2, low: 1 };

export function readState(body) {
  const m = STATE_RE.exec(body || '');
  return m ? JSON.parse(m[1] || m[2]) : null;
}
export function stateMarker(state, html = true) {
  return html ? `<!-- wrkr-review:state ${JSON.stringify(state)} -->` : `[//]: # (wrkr-review:state ${JSON.stringify(state)})`;
}

/** `wrkr-review pr`: detect the host from CI variables or the remote, then review. */
export async function runPr(args = {}) {
  const root = args.repo || process.env.WRKR_WORKSPACE || process.cwd();
  const remoteUrl = git(root, ['remote', 'get-url', 'origin'], { allowFail: true })?.trim() || null;
  const env = args.host ? { ...process.env, WRKR_GIT_HOST: args.host } : process.env;
  const d = detectHost(env, { remoteUrl, pr: args.pr });
  console.log(`wrkr-review: ${describeHost(d)}`);
  if (d?.kind === 'github' && process.env.GITHUB_ACTIONS && !args.pr) {
    const { runGithub } = await import('./github.js'); // keeps @wrkr replies and the event handling
    return runGithub(args);
  }
  if (!d?.number) { console.log('wrkr-review: not a pull request build (no PR number); nothing to post. Use `wrkr-review` for a local review.'); return 0; }
  const host = createHost(d);
  const cfg = loadConfig(root, args.config);
  return reviewPullRequest(host, root, cfg, d.number, { full: !!args.full, args });
}

export async function reviewPullRequest(host, root, cfg, num, { full = false, args = {} } = {}) {
  const flavor = host.flavor;
  const pr = await host.getPr(num);
  if (pr.draft && !cfg.reviewDrafts && !args.pr && host.kind !== 'github') { console.log('draft pull request, skipping'); return 0; }
  for (const sha of [pr.baseSha, pr.headSha]) if (sha && !revParse(root, sha)) git(root, ['fetch', '-q', '--no-tags', 'origin', sha], { allowFail: true });
  if (!revParse(root, pr.headSha)) for (const ref of host.fetchRefs(num, pr)) { git(root, ['fetch', '-q', 'origin', ref], { allowFail: true }); if (revParse(root, pr.headSha)) break; }
  if (!pr.baseSha && pr.baseRef) { git(root, ['fetch', '-q', 'origin', pr.baseRef], { allowFail: true }); pr.baseSha = revParse(root, 'FETCH_HEAD'); }
  // some hosts give short hashes (Bitbucket Cloud): use the full ones from here on
  for (const k of ['baseSha', 'headSha']) { const full40 = pr[k] && revParse(root, pr[k]); if (full40) pr[k] = full40; }
  if (!pr.headSha || !revParse(root, pr.headSha)) throw new Error(`head commit ${pr.headSha || '?'} of #${num} is not in the checkout; fetch it (full clone) and run again`);

  const comments = await host.summaryComments(num);
  const summary = comments.find((c) => STATE_RE.test(c.body || ''));
  const state = (summary && readState(summary.body)) || { sha: null, dismissed: [] };
  const posted = new Set();
  for (const b of await host.inlineBodies(num)) { const fp = FP_RE.exec(b || ''); if (fp) posted.add(fp[1]); }

  // incremental: only the lines changed since the last reviewed commit
  let onlyLines = null;
  if (!full && state.sha && state.sha !== pr.headSha && revParse(root, state.sha)) {
    const isAncestor = git(root, ['merge-base', '--is-ancestor', state.sha, pr.headSha], { allowFail: true }) !== null;
    if (isAncestor) {
      onlyLines = new Map();
      for (const f of parseDiff(diffText(root, state.sha, pr.headSha))) {
        const s = new Set();
        for (const h of f.hunks) for (const l of h.lines) if (l.type === '+') s.add(l.newLine);
        if (s.size) onlyLines.set(f.path, s);
      }
      if (!onlyLines.size) { console.log('no new code since last review'); return 0; }
    }
  } else if (!full && state.sha === pr.headSha) { console.log('already reviewed this commit'); return 0; }

  const r = await review({ root, base: pr.baseSha, head: pr.headSha, title: pr.title, body: pr.body || '', config: cfg, onlyLines, noLlm: !hasKey() });
  const dismissed = state.dismissed || [];
  const fresh = r.findings.filter((f) => !posted.has(f.fingerprint) && !dismissed.includes(f.fingerprint));

  // 1) line comments
  const inline = fresh.filter((f) => f.in_diff);
  if (inline.length) {
    const list = inline.map((f) => {
      const line = f.end_line || f.line;
      return { path: f.file, line, ...(f.end_line ? { startLine: f.line } : {}), body: commentBody(f, { ...flavor, anchor: line }) };
    });
    const text = `wrkr review: ${inline.length} new finding${inline.length > 1 ? 's' : ''}${onlyLines ? ' in the latest commits' : ''}.`;
    await host.postInline(num, pr, list, text);
  }

  // 2) summary comment (create or update in place)
  const newState = { sha: pr.headSha, dismissed, v: 1 };
  const md = summaryMarkdown(r, { inline: true, html: flavor.html, marker: stateMarker(newState, flavor.html) });
  if (summary) await host.updateSummary(num, summary.id, md, summary);
  else await host.createSummary(num, md);

  // 3) pass/fail
  const gate = SEV[args.failOn || cfg.failOn || 'none'];
  const tripped = r.findings.filter((f) => !dismissed.includes(f.fingerprint)).some((f) => SEV[f.severity] >= gate);
  await host.setStatus(num, pr, {
    conclusion: tripped ? 'failure' : (r.findings.length ? 'neutral' : 'success'),
    title: r.summary.headline, summary: md,
    annotations: r.findings.slice(0, 50).map((f) => ({ id: f.fingerprint, path: f.file, startLine: f.line, endLine: f.end_line || f.line, severity: f.severity, level: SEV[f.severity] >= 3 ? 'high' : 'warning', title: f.title, message: `${f.why}\nFails when: ${f.scenario}` })),
  });

  // 4) files for SARIF upload / the dashboard
  const out = args.out || 'wrkr-review.json';
  writeProject(process.cwd(), out, JSON.stringify(r, null, 2));
  writeProject(process.cwd(), args.sarif || 'wrkr-review.sarif', JSON.stringify(toSarif(r), null, 2));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `findings=${r.findings.length}\nresult=${out}\ncost_usd=${r.cost.total_usd}\n`);
  if (process.env.WRKR_API_KEY && cfg.upload !== false) { try { const { uploadResult } = await import('../model/cloud.js'); await uploadResult(r, { repo: host.repo, pr: num, host: host.kind }); } catch (e) { console.log(`upload skipped: ${e.message}`); } }
  console.log(r.summary.headline);
  return tripped ? 1 : 0;
}
