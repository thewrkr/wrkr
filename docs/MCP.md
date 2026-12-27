# The wrkr MCP server, CLI entry point and Cloud API

`npx thewrkr mcp` runs the wrkr as an MCP server over stdio (official `@modelcontextprotocol/sdk`).
Code: [cli/mcp.js](../cli/mcp.js) (transport), [cli/mcp-tools.js](../cli/mcp-tools.js) (tools),
[cli/cloud.js](../cli/cloud.js) (Cloud client), [cli/start.js](../cli/start.js) (`wrkr` with no
arguments, `wrkr init`, `.wrkr.yml`). Tests: `node --test cli/mcp.test.mjs`.

This file is also the contract for two things built elsewhere: the **review and security binaries**
(their `--json` output) and the **wrkr Cloud API** (the endpoints the client calls). The client side
is done; where the other side does not exist yet, this says what it must do.

## Tools

`path`, `app` and `report` have to lie in the project the server was started in.

| Tool | Input | Runs | Status |
|---|---|---|---|
| `check_accessibility` | `url` or `app` (folder with a built site), `pages`, `where` | in-process: `cli/scan.js` (an `app` folder is served by `fix/prove.js`) | real |
| `check_agent_readiness` | `url`, `pages[]`, `where` | in-process: `engine/agent/run.js` | real |
| `review_change` | `path`, `base`, `pr`, `ai`, `agent`, `where` | the `@thewrkr/review` npm dependency (or `wrkr-review` on PATH), with the AI `wrkr ai` resolves (your coding agent over ACP, your key, an endpoint, or the wrkr credits), or Cloud | real; with no AI set up at all it returns the packed context so the calling agent writes the review itself |
| `check_change` | `path`, `base`, `checks[]`, `agent` | review + security (+ accessibility when a URL is set) on the current change, findings with file and line | real |
| `list_findings` | `check`, `severity`, `limit` | the latest local runs (`.wrkr/runs`), dismissed ones marked | real |
| `dismiss_finding` | `id`, `reason` | `.wrkr/dismissed.json`, synced to the org when logged in | real |
| `scan_security` | `path`, `diff`, `pr`, `where` | `wrkr-security --json ...`, or Cloud | needs the binary (contract below) |
| `verify_change` | `start`, `url`, `base_url`, `base`, `goal`, `path`, `agent`, `ai`, `pr`, `where` | here (`cli/verify`): runs the app for the base and the change (`start`, a free `PORT` each; the base in a git worktree), signs in when `WRKR_VERIFY_USER`/`WRKR_VERIFY_PASSWORD`/`WRKR_VERIFY_LOGIN_PATH` are set, drives the screens the change touches (the engine's flows and the AI's), and reports each broken flow with a repro test in `.wrkr/verify/`; `where: cloud` (or `pr` alone, logged in) runs it in the Cloud | real (local) |
| `explain_finding` | `id` | the latest local reports, else `GET /v1/findings/:id` | real (local) |
| `fix_finding` | `id`, `path`, `apply`, `use_model`, `where` | accessibility: `fix/index.js` (`runFix`: build, fix, rebuild, re-measure; only proven fixes); review/security: the binary's `fix.patch` (`git apply` with `apply: true`), else the `fix` tool's path; agent readiness: the fix text; or Cloud | real (local) |
| `fix` | `id` or `report`, `path`, `agent`, `apply`, `apply_unproven` | review/security: `fix/code.js` (`codeFixes` in cli/mcp-tools.js, the same path as `wrkr fix <id|report.json>`): a patch by the user's AI (coding agent over ACP first, else key or endpoint), proven on a copy (repro test fails before, passes after; build/typecheck green; security re-scan no longer reports it); labels proven / generated but not proven / suggestion; `apply: true` writes proven fixes only | real (local) |

Every result is two text blocks: a plain-words summary (counts, the top findings with their ids),
then the JSON. Errors are `isError: true` with what to do (install a browser, install a binary, set a
key). Defaults come from `.wrkr.yml` (`url`, `app`, `pages`, `mode`).

**Resources:** `wrkr://runs/latest` (the latest run of each check, `wrkr.report/v1`, from
`.wrkr/runs/`), `wrkr://config` (the effective `.wrkr.yml` with defaults and any problems in it), and
`wrkr://report/<area>` for the older per-area reports. The full accessibility report (HTML, JSON, SARIF) goes to
`.wrkr/accessibility/`; its delta memory to `.wrkr/memory/`.

**Finding ids:** accessibility, the finding's fingerprint (its first 12 characters are enough);
agent readiness, `agent:<check id>`; review and security, the binary's `id`.

**Where a tool runs** (`where`: `auto` | `local` | `cloud`; default `WRKR_MODE`, then `mode` in
`.wrkr.yml`, then `auto`): `auto` runs in the Cloud when `WRKR_API_KEY` is set **and** the Cloud can
reach the target (a public http(s) URL, or a pull request); local URLs, private addresses and folders
run here. `cloud` without a key is an error that says how to set one. `verify_change` runs here unless
`where` is `cloud` (or only `pr` is given and you are logged in).

**stdout** is the protocol: in `wrkr mcp`, `console.log` goes to stderr, and the engine logs to stderr.

## The review and security binaries (contract)

Lookup, per area (`review`, `security`): `WRKR_<AREA>_BIN`, then the package that is installed with the wrkr, run on
the same Node, then `wrkr-<area>` on `PATH` (with `PATHEXT` on Windows), without the folders that belong to the project. A path whose file name is `wrkr` / `wrkr.exe`
is called with the area as its first argument (`wrkr review --json ...`). No shell is involved.
Both packages lie in `engine/review` and `engine/security` of the installed `thewrkr`.

### Invocation

```
wrkr-review   --json --path <repo dir> [--base <ref>] [--pr <number|url>]
wrkr-security --json --path <repo dir> [--base <ref>] [--pr <number|url>] [--diff -]
```

- The working directory is `--path`.
- `--base`: compare the working tree (committed and uncommitted changes) with this ref. Without it,
  the tool picks (the default branch's merge base is the expected choice) and reports it in `target.base`.
- `--pr`: review that pull request instead of local changes (the tool fetches it; GitHub token from
  the tool's own environment, e.g. `GITHUB_TOKEN` / `gh auth token`).
- `--diff -`: security only: the unified diff to scan is on **stdin**.
- stdin is empty otherwise (closed at once).

### Output (stdout, one JSON document)

```jsonc
{
  "schema": "wrkr-review/1",            // or "wrkr-security/1"
  "tool": { "name": "wrkr-review", "version": "0.1.0" },
  "target": { "path": "/abs/repo", "base": "origin/main", "head": "<sha>", "pr": null },
  "summary": { "findings": 2, "bySeverity": { "high": 1, "low": 1 } },
  "findings": [
    {
      "id": "review:3f9a1c2b",            // required; stable for the same code, unique in the report
      "severity": "high",                  // required: critical | high | medium | low | info
      "title": "Query built from request input",   // required, one line
      "message": "req.query.q reaches db.raw() unescaped.",   // plain words, may be several lines
      "file": "src/db.js", "line": 12, "endLine": 14,   // repo-relative, 1-based; optional for repo-wide findings
      "rule": "sql-injection",             // optional
      "category": "correctness",           // optional (review: correctness | security | performance | maintainability | convention)
      "cwe": "CWE-89",                     // optional, security
      "evidence": "db.raw(`select * from t where x = ${q}`)",   // optional
      "fix": {                             // optional
        "description": "Pass q as a bound parameter.",
        "patch": "--- a/src/db.js\n+++ b/src/db.js\n@@ ... @@\n..."   // unified diff, applies with `git apply` at the repo root
      }
    }
  ]
}
```

- Exit code **0** when the run completed (findings or not); **1** is also accepted when the JSON is
  valid (a `--fail-on` style exit); anything else, or stdout that is not this JSON, is reported to
  the agent as an error with the first 800 characters of stderr.
- Progress and logs go to **stderr** only.
- The MCP server shows the top 15 by severity in the summary, keeps the whole report as
  `wrkr://report/<area>`, and finds `id`s there for `explain_finding` / `fix_finding`.

## Cloud API (contract for the wrkr Cloud)

The client is [cli/cloud.js](../cli/cloud.js). This is the contract it speaks to the wrkr Cloud:

- **Base URL:** `WRKR_API_URL`, default `https://api.thewrkr.com`.
- **Auth:** `Authorization: Bearer <WRKR_API_KEY>` on every request. Keys are per account, created
  and revoked in the account; stored hashed. A missing or unknown key: 401.
- **JSON** both ways. Errors: `{"error": {"code": "...", "message": "..."}}` with 400 (bad input),
  401 (key), 402 (plan or credit needed), 403 (not allowed for this key), 404, 429 (too many runs;
  `Retry-After`), 5xx. The client shows the message with a plain-words hint for 401/402/403/429.

### `POST /v1/runs`

```jsonc
// request
{ "tool": "check_accessibility", "input": { ... }, "client": { "name": "wrkr-mcp", "version": "1.0.0" } }
// 202
{ "id": "run_...", "status": "queued", "pollAfterMs": 2000 }
```

`tool` is the MCP tool name. `input` per tool, as the client sends it:

| tool | input |
|---|---|
| `check_accessibility` | `{url, pages}` (public URLs only; private addresses refused) |
| `check_agent_readiness` | `{url, pages[]}` |
| `review_changes` | `{pr?, base?, diff?, repo, head}`: `repo` is the `origin` remote URL, `head` the local HEAD sha; with no `pr`, `diff` is `git diff <base or HEAD>` of the working tree |
| `scan_security` | same as review |
| `verify_change` | `{pr?, url?, goal?, repo, head, branch}`: verify the pushed `head` (or the PR, or the preview URL); `goal` is what the change should do, in the user's words |

The Cloud needs access to private repositories for `pr`/`repo` (a GitHub App installation on the
repository); without it, answer 403 with a message that says how to install it.

### `GET /v1/runs/:id`

```jsonc
{ "id": "run_...", "status": "queued" | "running" | "done" | "failed",
  "pollAfterMs": 2000,                         // optional
  "result": { "summaryText": "...", ... },     // when done
  "error": { "code": "...", "message": "..." },// when failed
  "reportUrl": "https://thewrkr.com/r/...",// optional: the run's page (history, evidence)
  "usage": { "price": 0.12, "currency": "USD" } }
```

`result` per tool: the **same JSON the local path returns** (accessibility: `{summary, pages,
findings[]}` with `id`s; agent readiness: `{score, grade, caps, parts, site, operability, next}`;
review/security: the binary report above; verify: `{verdict: "pass" | "fail" | "partial", checks[],
findings[]}` with findings in the review/security finding shape), plus `summaryText`, the plain-words
summary the agent sees first. The client polls until `done` or `failed`, for up to 10 minutes; a run
still going is returned with its id and status, and keeps running in the Cloud.

### `GET /v1/findings/:id`

`{area, finding}`: a finding from any of the account's runs (for `explain_finding` when the latest
local reports do not have it). 404 when unknown.

### `POST /v1/findings/:id/fix`

Request `{input: {remote, head, branch}, client}`; answers like `POST /v1/runs` (a run, polled the
same way). `result`: `{summaryText, patch?, pr?}`: a proven patch, or the URL of a pull request
opened with it.

## Zero config

- `npx thewrkr` (no arguments): detects the git repo and remote, the framework (Next.js, Vite,
  SvelteKit, Angular, ...) and its dev port, a built site (`dist/`, `build/`, `out/`, ...),
  `.wrkr.yml`, the workflow, `WRKR_API_KEY`, a model key and the review/security binaries, and prints
  what to run next. It runs no check and sends nothing.
- `npx thewrkr init [--force]`: writes `.wrkr.yml` and `.github/workflows/wrkr.yml` (the
  `thewrkr/wrkr@v1` action on pull requests and pushes to the default branch; files that exist are
  kept unless `--force`).
- `WRKR_*` settings (`WRKR_API_KEY`, `WRKR_API_URL`, `WRKR_MODE`, `WRKR_REVIEW_BIN`,
  `WRKR_SECURITY_BIN`) are read from the project's `.env` when git does not have that file; see `.env.example`.
