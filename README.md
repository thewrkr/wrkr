# the wrkr

See every screen and state of your app — signed-in screens included — understand each
one, be right about what's wrong, and fix it. One command runs **code review, test &
verify, security, and accessibility for both people and agents**, each finding backed by
evidence and a proven fix.

Open source, headless by design — CLI and MCP. Apache-2.0, with the worlds/worlds
sealed-world engine source-available under the Elastic License 2.0 (self-host it, don't
resell it as a service). Bring your own AI, or use the wrkr Cloud. Website: <https://thewrkr.com>.

```sh
npx thewrkr check
```

## The checks, and a fix

| Check | Command | What it does |
|---|---|---|
| **Code review** | `wrkr review` | Reviews your diff, branch, or PR in full context — a few specific findings with committable suggestions, not noise. |
| **Test & verify** | `wrkr verify` | **Proves your change works**: runs your app before and after, exercises what the change touches, and reports the flows it broke — with a test to rerun. |
| **Security** | `wrkr security` | Dependencies, secrets, and code vulnerabilities. |
| **Accessibility — people** | `wrkr accessibility <url>` | WCAG 2.2 A/AA on every state, with evidence (element, markup, screenshot) and a VPAT report. Alias `a11y`. |
| **Accessibility — agents** | `wrkr accessibility <url> --agents` | Whether AI agents can find, read and use your site: APIs, MCP, `llms.txt`, machine-readable structure. Alias `agents`. |
| **Fix** | `wrkr fix <id>` | A *proven* fix: your AI writes the patch, a test fails before and passes after, the build stays green, and it's re-scanned — applied on your yes, or opened as a PR with `--pr`. |

Run one, or run `wrkr check` for every check enabled in `.wrkr.yml`: one exit code, one report.

## Quick start

```sh
npx thewrkr init      # writes .wrkr.yml and a CI workflow for your git host
npx thewrkr ai        # connect your AI: your coding agent, your API key, or Cloud credits
npx thewrkr check     # every enabled check, one report
```

Node.js is the only hard requirement. Browsers for accessibility and verify install on
first use; `wrkr doctor` shows what's set up on your machine.

## What each check needs

- **Code review** — a git repo and an AI (see *Your AI, or ours* below). Reads each
  changed hunk inside its whole function, with its callers, definitions, and tests, from
  a symbol graph it caches per repo.
- **Security** — a git repo. Works out of the box; the scan engine ships with the install.
- **Accessibility** — a running URL (or a built-site folder) and a browser. No AI required.
  Add `--agents` for the agent lens (APIs, MCP, machine-readable structure).
- **Test & verify** — how to run your app (`--start "npm run dev"` or `--url http://localhost:3000`),
  a browser, and a git base to compare against. Docker is used only for the deeper isolated
  run; without it, verify falls back to a screen diff.
- **Fix** — a git repo and an AI agent (`--agent claude`).

## For your coding agent (MCP)

```sh
wrkr mcp install claude   # or: cursor, vscode, codex
```

Your agent calls the same checks as tools, with the same evidence and the same proven fixes.

## Where it runs

- **CLI** — `wrkr`; results as text, `--json`, `--sarif`, or a static HTML conformance report
- **CI** — `wrkr init` writes a workflow for your git host; `--post` puts one status and
  inline comments on the pull request
- **MCP** — for Claude, Cursor, VS Code, and Codex
- **Git hooks** — `wrkr hook install`: secrets on commit, secrets + review + security on push

## Your AI, or ours

`--ai auto` (the default) uses, in order: your signed-in coding agent, your API key, your
own endpoint, the wrkr Cloud's credits once you say yes, else nothing. You're never locked
to one model, and review and fix run with whichever you choose. No API key is required —
your signed-in coding agent works on its own, and three of the checks need no AI at all.
Your own endpoint is the one you name, in `WRKR_AI_URL` or with `--ai endpoint:<address>`. An address that
only `.wrkr.yml` names gets nothing until you name it too. If it needs a key, set `WRKR_AI_KEY`: your key for
Anthropic or OpenAI is never sent there.

## A project somebody else wrote

`wrkr review` and `wrkr security` start nothing that the project brings, and leave out a link in it that leads to
a file elsewhere. Its own ESLint, and a coding agent that
loads the project's settings (Codex, Gemini CLI, opencode, Copilot CLI), wait for your yes: `wrkr trust`, once per
project. `wrkr verify` and `wrkr fix` do run the project's code, and `wrkr check` includes verify when you gave it a
start command or an address. Use an installed
copy there (`npm i -g thewrkr`), not `npx`. The limits are in [SECURITY.md](SECURITY.md).

## Open source and Cloud

The OSS is the **full engine, headless**: every check, the fix, and rich output (text,
JSON, SARIF, HTML report) through the CLI and MCP — Apache-2.0, and yours to run
anywhere. The sealed-world execution engine (worlds/`worlds`) that powers deep
`verify` is **source-available under the Elastic License 2.0**: read it, self-host it with
your own Docker and AI key, modify it — just don't offer it to others as a hosted service.
The **wrkr Cloud** runs it for you: hosted sealed-world runners (no Docker or ops),
turnkey CI/PR checks on your repos, a dashboard, your organization's history across repos,
and collaboration. `wrkr login` connects it, `wrkr sync` uploads your runs.

## Learn more

- `wrkr explain <id>` — why a finding is a problem, how it was checked, and how sure it is
- `wrkr dismiss <id> <reason>` — not a problem here; learned for this repository
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) · [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md)

## License

Apache-2.0, except the worlds/`worlds` sealed-world engine (`packages/worlds*`),
which is source-available under the **Elastic License 2.0**. See [LICENSE](LICENSE),
[LICENSING.md](LICENSING.md) for the split, and [NOTICE](NOTICE).
