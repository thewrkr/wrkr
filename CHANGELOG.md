# Changelog

All notable changes to the wrkr are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## 1.0.3

A security fix. Please update, above all if you look at projects or pull requests that somebody else wrote.

Who is affected: everybody who ran 1.0.0, 1.0.1 or 1.0.2 on a project or a pull request that somebody else wrote, also
in CI. Such a project could have programs started with your rights, although you only looked at it. It could have your
code and your AI key sent to an address of its choice, and have files of yours, such as a `.env`, read or overwritten.
We found this ourselves and know of nobody it happened to.

What is different now:

- **Programs.** wrkr starts only programs of yours, from your PATH, never one that belongs to the project. `review_bin`,
  `security_bin`, `review.bin` and `security.bin` in `.wrkr.yml` are ignored: set `WRKR_REVIEW_BIN` or `WRKR_SECURITY_BIN`
  in your shell. The project's own ESLint and Ruff, and repro tests that `.wrkr.yml` switches on, wait for your yes.
- **Settings.** A `.env` that is in git no longer sets anything of wrkr's, and wrkr says so. Your own works as before.
  Outside a git repository an installed copy does not read it at all: set it in the shell. `wrkr-review` alone reads no
  `.env` any more.
- **The address of the AI.** One that only `.wrkr.yml` or a coding agent names gets nothing until you name it too:
  `WRKR_AI_URL`, or `--ai endpoint:<address>`.
- **Your coding agent** starts in a folder of ours, may only read files of the project, and Claude Code is told to leave
  the project's settings aside. Codex, Gemini CLI, opencode and Copilot CLI offer us no sure way for that, so they wait
  for your yes.
- **Your files.** wrkr reads only what belongs to the project, writes nothing through a link, and says what it left out.
  An AI that asks wrkr for a file by its name gets only what git has. The local page server gives only what git has, or a
  built folder that git ignores. A `CLAUDE.md` or `AGENTS.md` of your own that is a link to a file in your home is not
  read any more: copy it into the project.
- **Over `wrkr mcp`** a coding agent can only name folders and reports in the project wrkr was started in.
- **New files are looked at only after `git add`**, by every check and by `wrkr fix`. wrkr tells you when there are some:
  add those that belong to the change, never a file with secrets.
- **In CI** the settings, ignore lists and learnings all come from the base branch, so a pull request cannot loosen its
  own checks. The workflow that `wrkr init` writes takes an address from `.wrkr.yml` as plain text only.
- **Your key for Anthropic or OpenAI went to your own AI address too**, when you had named one (`WRKR_AI_URL`,
  `--ai endpoint:<address>`) and such a key was set. It now gets only `WRKR_AI_KEY`. **If you used such an address and the
  server is not yours alone, or keeps logs, replace that key** at Anthropic or OpenAI.

The scanner's own programs (`@thewrkr/security-<system>`) are 1.0.1 for this, and wrkr 1.0.3 asks for exactly those.
`npm ci` in a clone of this repository works again: the lock file lacked them.

**New: `wrkr trust`.** Your yes to one project, said once and kept in your own settings folder. It also holds for changes
you check out there later. `wrkr trust off` takes it back.

What you may have to do:

- ESLint of your project in the review, or a coding agent other than Claude Code: run `wrkr trust` there once.
- In CI, the same: a step `wrkr trust` before `wrkr check`. Only do this where you trust who can open a pull request.
- An AI address only in `.wrkr.yml`: set `WRKR_AI_URL` as well, in CI too.
- Your own AI address needs a key: set `WRKR_AI_KEY`. The one for Anthropic or OpenAI is not used for it any more.
- A command in `WRKR_AGENT_CMD` now starts in our folder, so name its files with full paths.
- A site that `accessibility.app` names and whose pages load files git does not have, from `node_modules` say: start it
  yourself and pass its address with `--url`. A built folder that git ignores works as before. `wrkr fix` on a site
  without a build leaves such files out as well.
- An agent that works on several projects over MCP: start wrkr in each of them.

What is not closed, so do not take wrkr as a shield against a hostile project: `wrkr verify` and `wrkr fix` run the project,
and `wrkr check` includes verify when you gave it a start command or an address. `wrkr check` opens the web addresses
`.wrkr.yml` names. A project that reaches you as an archive with its own `.git` folder can have programs started by git
itself. And `npx thewrkr` inside a project lets npm follow that project's settings before we start: install it
(`npm i -g thewrkr`) instead. SECURITY.md has the list.

## 1.0.2 (2026-12-23)

A safety fix. If you use `wrkr verify`, please update.

`wrkr verify` presses the buttons of your app on two versions. In 1.0.1 and earlier, when an app on your computer talked
to a server elsewhere (a hosted API, perhaps production), those presses could change real data there. We found it
ourselves and know of nobody it happened to.

- Requests that do more than read no longer leave your computer when the app under test runs on it. They are held, and
  the report lists them. This covers web requests, beacons and sockets. GraphQL queries still pass; mutations do not.
- What the app reads elsewhere is fetched once and given to both versions, so data that changes meanwhile is not
  reported as a difference.
- Two things to know. A sign-in you configured is still sent. And an app that you point `--url` at on another computer is
  not guarded: verify then works on that app as it is.

## 1.0.1 (2026-12-20)

Fixes from installing 1.0.0 from npm and running every command on a small app with planted bugs.

- `wrkr verify` no longer crashes: its drivers were left out of the package.
- `wrkr fix` no longer crashes, with a coding agent or with a key.
- `wrkr review` uses your `ANTHROPIC_API_KEY` when Claude Code is installed but signed in only
  through that key (it used to pick Claude Code and stop with "not signed in").
- `wrkr fix 2` and `wrkr explain 2` mean the second finding in the list you were just shown, and
  the short ids the lists print are accepted everywhere (CLI and MCP).
- `wrkr verify` leaves wrkr's own output (`.wrkr/`, `wrkr-report/`) out of the change it tests,
  says each difference once, and records what its AI judge cost on a key.
- Without the worlds runtime (not in the npm package yet), verify says so and compares screens.
- Accessibility findings from IBM Equal Access carry IBM's own title, explanation and help link,
  and are no longer credited to axe-core; 13 checks of our own that showed a bare rule id now
  explain what is wrong and how to fix it.
- Publishing now fails if a file the commands load is missing from the package.

## 1.0.0 (2026-12-19)

The first open-source release of the wrkr, under Apache-2.0, with its first feature: accessibility.
Everything below runs on your own machine or CI; the fix agent uses your own model key (BYOK).

- The product is the wrkr (https://thewrkr.com); accessibility and agent readiness are its
  features. The npm package is `thewrkr`, the command `wrkr`, the source github.com/thewrkr/wrkr
  and the Action `thewrkr/wrkr@v1`. Earlier names stay installed as other names for the same
  command: `wrkr` (the accessibility feature's first name) and `thewrkr` (the product's name for a
  day before this release). `wrkr a11y <command>` is the same as `wrkr <command>`. Settings keep
  their `WRKR_*` names.

### Map every state of an app

- `wrkr map <app-url>`: reads the routes from the app's own shipped bundles and renders every one
  signed in, answering the app's API calls with data built from what its code reads. No backend,
  test account or real sign-in. Says which routes render cleanly, which only broken and which not at
  all, with a screenshot and a rebuild recipe per state.
- What the mapper learns about an app is cached (`.statemap-cache/`), so a second run of the same
  build is much faster; `--relearn` starts over.
- Landing on each route is bounded and its outcomes cached; lists are built with the values the code
  looks for in them; hash-routed apps, list paging and phone-width retries are handled; errors that
  name what they need ("missing an id", "is not iterable") are repaired from the code.
- `wrkr scan --app-url <url> --explore`: checks every explored state (signed in and out, response
  variants), and with interactions on by default, the dialogs, menus, tabs and form errors a user
  opens from them.

### Agent readiness

- `wrkr agent`: a 0-100 score with an A+ to F grade for whether AI agents can find, read and operate
  an app. Site checks (robots rules for AI agents, llms.txt, sitemap, structured data, markdown, MCP
  server card and handshake, MCP error model and auth, OpenAPI, REST hygiene, OAuth discovery,
  WebMCP) and per-state checks of every mapped screen (named, unique, meaningful and native controls,
  labels, structure, hidden prompt injection), linked to the WCAG findings they share.
- `--statemap` / `--explored` score every reached state, signed-in screens included;
  `--generate-files` drafts llms.txt, a robots.txt section for AI agents and an MCP server card;
  `--min-score` gates CI.
- Agent tasks: real agents (scripted or Claude) doing tasks on mocked apps, graded by what the page
  and the app's API calls show. Results on 9 apps: `engine/agent/TASKS-RESULTS.md`.

### Accessibility checks

- WCAG 2.2 checks in a real browser: axe-core plus Tab traversal, keyboard traps, focus visibility by
  pixel diff, contrast on rendered pixels, reflow at 320 px, text spacing and resize, hover content,
  target size by hit-testing, animated GIFs, language of parts, and more.
- A precision gate: a rule may report "fail" only with measured precision at axe-core's level on
  evidence we did not write; everything else is "review". See `docs/HEURISTICS.md` and
  `docs/BENCHMARKS.md`.
- Every finding carries its evidence (screenshot, accessibility-tree role and name, measured values,
  criterion text, how to fix it). Reports in HTML (self-contained), JSON and SARIF; delta runs
  (new, regressed, fixed, persisting) with `--new-only` for CI; a hash-chained run ledger.
- Optional personas and flows (`--flows`: keyboard-only, 400% zoom, Orca screen reader with `--sr`)
  and repository builds in a gVisor sandbox (`--repo`).

### Fixes

- `wrkr fix <repo-dir>`: rule-based fixers, applied to a fresh copy, rebuilt and re-scanned; a fix
  is kept only if its finding is gone and no page got a new finding.
- The fix agent (`--agent`): Claude (OpenAI as backup) writes fixes for what the rule-based fixers
  leave, through the same proof plus the repository's tests and a screenshot diff. Fix memory turns
  each proven fix into a template reused with no model call; a model ladder, prompt caching and the
  Batch API (`--batch`) keep the cost down; `--max-cost` caps the spend.

### Self-host and Cloud

- The scan API and web viewer (`api/`, `web/`) self-host: `docs/SELF-HOST.md`.
- Pricing for the wrkr Cloud, the hosted service, is in `fix/agent/pricing.js`.

### Install

- The engine finds a browser itself: the exact Playwright build, a compatible cached build or the
  system Chrome/Edge, else it installs that build once (`WRKR_BROWSER_INSTALL`).
- An installed copy reads only `WRKR_*` settings from a project's `.env`, never its API keys; a BYOK
  key comes from the shell.

## 0.7.0-beta.1

Pre-release (not published): the WCAG checker with the precision gate, reports, delta runs and the
run ledger.
