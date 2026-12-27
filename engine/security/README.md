# the wrkr security

Finds real, exploitable security issues in a repository or a pull request and says, in plain words, what is wrong, where, how an attacker uses it, how sure we are, and how to fix it. The static engine needs no key and no account. AI triage is optional: bring your own Anthropic key, or use wrkr Cloud.

## Start

```bash
# prebuilt for Linux x64/arm64, macOS arm64 and Windows x64: no Rust needed
npx @thewrkr/security --json --diff - < change.diff   # only what a diff adds or touches, as wrkr.report/v1
npm i -g @thewrkr/security                            # installs `wrkr-security` (and `thewrkr-security`)
# or build it: cargo install --path crates/security

wrkr-security                                  # scan the current repo
wrkr-security --base origin/main               # PR mode: only what the change introduces or touches
wrkr-security --pr 12                          # only what pull request 12 changes (gh, or GITHUB_TOKEN)
wrkr-security --json > report.json             # the wrkr report envelope (wrkr.report/v1)
wrkr-security --sarif results.sarif            # SARIF 2.1.0 for GitHub code scanning
wrkr-security --fail-on high                   # exit 1 when a high/critical finding is present

# optional AI triage (Node 18+): confirms/dismisses each code finding, writes the exploit and the fix
ANTHROPIC_API_KEY=... npx @thewrkr/security --ai
npx @thewrkr/security explain --report report.json --id <finding id>
```

What runs:

| Check | How | Needs |
|---|---|---|
| Code (Java, JavaScript/TypeScript, Python, and the `<script>` blocks of Vue, Svelte and HTML files) | taint tracking from request input to SQL, shell, eval, file system, HTML output, LDAP, XPath, redirects, outbound requests, deserializers, templates, session; constant folding, collection modelling, sanitizer classes, cross-function summaries | nothing |
| Code and config by pattern (C#, F#, Terraform/HCL, Dockerfile, Kubernetes YAML, GitHub Actions, SQL, shell, Vue/Svelte/HTML templates, Perl, R, Objective-C) | SQL or commands built from strings, unsafe .NET deserializers, TLS checks turned off, raw HTML output (`Html.Raw`, `v-html`, `{@html}`); infrastructure open to the internet or unencrypted; containers running as root or privileged, `curl \| sh`, secrets in image layers, unpinned base images; workflow script injection from issue/PR text, unpinned third-party actions, `pull_request_target` checking out PR code, secrets exposed to every step; shell `eval` and unguarded `rm -rf $VAR/`. Code shapes are reported as suspected for the AI triage to confirm; config facts as reachable | nothing |
| Patterns | weak hash, weak cipher/ECB, predictable randomness used as a secret, cookies with Secure=false | nothing |
| Secrets | documented credential formats (AWS, GitHub, Slack, Stripe, Google, Anthropic, OpenAI, SendGrid, npm, private keys, DB URLs) + high-entropy `password = "..."`; values are masked in every output | nothing |
| Dependencies | lockfiles (package-lock, poetry.lock, Pipfile.lock, Cargo.lock, NuGet packages.lock.json) or pinned manifests (including .csproj/.fsproj, Directory.Packages.props, packages.config), checked against OSV.dev; advisories for packages your code never imports, or dev-only packages, go to a separate `unreachable` list | network to api.osv.dev (`--offline` skips) |
| Supply chain | **Malicious packages** (OSV `MAL-` advisories, critical); **look-alike names** (one typo or a `-js`/`python-` lure away from a popular npm, PyPI or crates.io package, suspected); **licences** with a policy in `.wrkr.yml`; **function-level reachability**: when an advisory names the vulnerable function, a package your code imports but never calls it from goes to the unreachable list, and one that does call it shows the call site | network to api.osv.dev and deps.dev (`--offline` keeps licences from lockfiles and names) |

Confidence levels: `verified` = the exact string reaching the sink was rebuilt from the code and the attack payload, rendered into it, changes its structure (static proof, nothing executed); `reachable` = a data path from attacker input to the sink with no sanitizer; `suspected` = risky pattern without a proven path. Findings are sorted by `risk` = severity weight x confidence weight.

## Config (optional): `.wrkr.yml`

```yaml
security:
  ignore: [vendor/, "**/generated/**"]
  disable_rules: [weak-hash]
  min_severity: low
  fail_on: high
  include_tests: false
  dependencies: true
  secrets: true
```

## GitHub Action (one line)

```yaml
permissions: { contents: read, pull-requests: write, security-events: write }
steps:
  - uses: actions/checkout@v4
  - uses: thewrkr/wrkr@main   # with: { anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }} } optional
```

On pull requests it scans only the change, posts one inline comment per new finding (never twice: comments carry the finding id), uploads SARIF to code scanning, writes a summary, and fails the check on `fail-on` (default `high`).

## JSON

`--json` prints the one report envelope every check of the wrkr prints, `wrkr.report/v1`
(JSON Schema: [schema/wrkr-report-v1.json](../../schema/wrkr-report-v1.json)): `check: "security"`,
`tool`, `target {path, base, head, pr}`, `summary {findings, bySeverity}` and `findings[]` with
`id: "security:<fingerprint>"`, `severity`, `title`, `message`, `file`, `line`, `endLine`, `rule`,
`category` (code | secret | dependency), `cwe: "CWE-89"`, `evidence` (the masked sink line), `fix.description`,
plus the engine's own `confidence`, `risk`, `attack`, `source`, `trace`, `dependency`, `ai`. Unreachable
advisories, dismissed findings, stats and notes are under `details`.

How the wrkr CLI and its MCP tool `scan_security` call it:

```
wrkr-security --json --path <repo dir> [--base <ref>] [--pr <number|url>] [--diff -]   # diff on stdin
```

`--format native` prints the engine's own JSON below (`wrkr.security/v1`, used by AI triage); `render`,
`--baseline` and `bench --report` read either form.

### Engine JSON (`schema: "wrkr.security/v1"`, `--format native`)

```jsonc
{
  "schema": "wrkr.security/v1",
  "tool": "wrkr-security", "version": "1.0.1",
  "root": "/abs/path", "mode": "repo" | "diff:<base>",
  "findings": [Finding],          // ranked, highest risk first
  "unreachable": [Finding],       // dependency advisories not reachable from shipped code
  "dismissed": [Finding],         // present after AI triage: judged false positives (kept for audit)
  "stats": { "files_scanned": 0, "functions_analyzed": 0, "dependencies_checked": 0, "elapsed_ms": 0 },
  "cost":  { "usd": 0.0, "model_calls": 0, "input_tokens": 0, "output_tokens": 0 },
  "notes": ["..."]
}
// Finding
{
  "id": "16 hex chars",           // stable fingerprint (no line numbers): use for dedupe / "new issues only"
  "rule": "sql-injection", "cwe": 89,
  "kind": "code" | "secret" | "dependency",
  "title": "SQL injection",
  "severity": "critical" | "high" | "medium" | "low",
  "confidence": "verified" | "reachable" | "suspected",
  "risk": 0..1000,
  "file": "relative/path", "line": 1, "column": 1, "end_line": 1,
  "snippet": "the sink line (secrets masked)",
  "message": "what is wrong, in plain words",
  "source": { "file": "", "line": 0, "note": "where attacker input enters" },   // taint findings
  "trace": [ { "file": "", "line": 0, "note": "" } ],                           // source -> ... -> sink
  "attack": "concrete input and what it does",
  "fix": "how to fix it",
  "dependency": { "ecosystem", "package", "version", "advisory", "aliases", "fixed_in", "manifest", "imported_by", "dev_only" },
  "ai": { "verdict": "true_positive" | "false_positive" | "uncertain", "confidence": 0..100, "reason", "exploit", "fix", "model" }
}
```

Other outputs: `--format sarif | markdown | comments` (comments = `[{id, path, line, severity, body}]` for PR bots); `wrkr-security render report.json --format ...` re-renders any saved report.

For an MCP server: `scan_repo` -> `wrkr-security --json --path <path>`; `scan_diff` -> `wrkr-security --json --path <path> --base <base>` (or `--diff -` with the diff on stdin); `explain_finding` / `fix_finding` -> `npx @thewrkr/security explain --report <report.json> --id <id>` (returns `{finding, ai, cost}`). Exit codes: 0 ok, 1 `--fail-on` threshold hit, 2 error.

## AI triage

Only where it adds accuracy: each code finding is shown to Claude Haiku 5.5 (cheap) with the code along its data path; it is escalated to Claude Sonnet 5.5 only when Haiku is unsure or wants to dismiss a high/critical finding. Confident false positives move to `dismissed`. Results are cached per finding+code. Budget cap per scan: `WRKR_AI_MAX_USD` (default 2). The report's `cost` carries the exact spend. Keys come from the environment only (`ANTHROPIC_API_KEY`, or `WRKR_API_KEY` + `WRKR_API_URL` for Cloud).

## Benchmark

`wrkr-security bench --benchmark <BenchmarkJava or BenchmarkPython checkout> [--other semgrep=semgrep.sarif]` scores against the OWASP Benchmark expected results with the official rule (a test counts as detected when a result with its CWE is in its file; score = TPR - FPR per category, averaged).

Results (2026-12-10, static engine, no AI unless noted; Semgrep CE 1.189.0 with `p/java`/`p/python` + `p/owasp-top-ten`, scored by the same code):

| Benchmark | wrkr | Semgrep CE |
|---|---|---|
| OWASP Benchmark Java v1.2 (2740 tests) | +100.0 (TP 1415, FP 0, FN 0) | +17.7 (TPR 59%, FPR 39%) |
| OWASP Benchmark Python v0.1 (1230 tests), first blind run | +36.2 | |
| BenchmarkPython after tuning on the even-numbered half: even (dev) / odd (held out) | +78.8 / +82.4 | |
| BenchmarkPython, all 1230 | +80.2 (TPR 90%, FPR 2.8%) | -0.8 (TPR 4%, FPR 2%; some misses are CWE-tag mismatches) |
| BenchmarkPython, all, with AI triage | +78.9 (TP 385, FP 2; precision 94.9% -> 99.5%) for $1.05 / 1171 findings | |

Read the Java number with care: the engine was developed against BenchmarkJava, so +100 shows the engine models every pattern that benchmark uses, not how it does on code it has never seen. The Python numbers are the honest generalisation signal: +36 blind, +82 on the held-out half after fixing general gaps found on the other half.

## Supply chain

```
wrkr-security sbom [PATH] [--format cyclonedx|spdx] [-o FILE] [--offline]
```

Writes a software bill of materials (CycloneDX 1.5 or SPDX 2.3 JSON) of every dependency the scan sees (lockfiles first, then pinned manifests; npm, PyPI, crates.io, NuGet, Maven, Go, RubyGems, Packagist), with package URLs and licences. Licences come from the lockfile or installed package, then from deps.dev (cached for a week; `--offline` skips the lookup).

Licence policy, in `.wrkr.yml`:

```yaml
security:
  licenses:
    deny: [GPL-3.0, AGPL-*]   # high-severity finding for any shipped dependency
    warn: [LGPL-*, MPL-2.0]   # low-severity finding
    include_dev: false        # dev-only dependencies are not judged unless true
```

Patterns match SPDX ids (`GPL-3.0` also matches `GPL-3.0-only` and `-or-later`; `*` at the end is a prefix). For `A OR B` you may pick either, so it is denied only when every alternative is; for `A AND B` every licence applies.
