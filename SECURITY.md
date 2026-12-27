# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue, pull request or discussion.

Use GitHub's private vulnerability reporting on this repository: the **Security** tab, then
**Report a vulnerability**. Only the maintainers see the report.

Or email **security@thewrkr.com**. Repository: <https://github.com/thewrkr/wrkr>.

Please include what you found, the version or commit, how to reproduce it, and what an attacker could
do with it. We will acknowledge the report, keep you informed while we work on a fix, and credit you
in the release notes unless you ask us not to. Please give us a reasonable time to release a fix
before you disclose the problem publicly.

## Supported versions

Security fixes go into the latest release. Older releases are not patched.

## Scope

In scope: the wrkr command line, engine, fix agent, report generator, the scan API and web viewer in
this repository, and the GitHub Action (`action.yml`).

Worth knowing when you assess a report:

- The wrkr loads the pages you point it at in a local browser and, in `wrkr map` and `--explore`,
  answers the app's own API calls with mock data. It never signs in to a real account.
- `--repo` builds untrusted repositories inside a gVisor sandbox (`builder/`, `infra/setup-gvisor.sh`).
  An escape from that sandbox is in scope.
- An installed copy reads only `WRKR_*` settings from a `.env` or `.env.local`, and only when git does not
  have that file: one that is in git came with the project and sets nothing. Without a git repository an
  installed copy reads neither. `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are taken from the shell environment.
  A path by which the wrkr could leak a key (into a report, a log, a patch or a model prompt) is in scope.
- The scan API (`api/`) refuses private and localhost addresses unless `WRKR_ALLOW_PRIVATE=1`; a way
  around that is in scope.

### Looking at a project you did not write

`wrkr review`, `wrkr security` and `wrkr accessibility` only look. They should start nothing the project
brings, send neither code nor keys to an address that only the project names, and read no file that is not the
project's: a link in it that leads somewhere else, or to a file git ignores such as your `.env`, is left out, and wrkr
says so. An AI or a coding agent that asks wrkr for a file by its name gets only what git has: not your `.env`, also
when a pull request takes it out of `.gitignore`. For the same reason files that git does not have yet are no part of
the change and are not scanned, reviewed or fixed; wrkr says how many there are. The local page server, which serves a
folder of the project to be checked (`accessibility.app`), gives a page only what git has too, or everything inside a
built folder that git ignores as a whole. A folder that `.wrkr.yml` names has to lie in the project. Over `wrkr mcp`
the same holds for every folder and report that a coding agent names. (Your own `.wrkr.yml` and the files written for
coding agents, such as `AGENTS.md`, are read without git having them.) Results go into `.wrkr` and the report folder,
never through a link there. In CI, on a pull request, `.wrkr.yml` and the team's learnings come from the base branch.
A way around that is in scope.

These wait for your yes to the project (`wrkr trust`, kept in your own settings folder, `wrkr trust off` takes
it back; it also covers changes you check out later):

- its own ESLint with its config, and a Ruff in its `.venv`
- Codex, Gemini CLI, opencode, Copilot CLI and other agents as the reviewer: they load settings a project
  brings (hooks, permissions, MCP servers) and we know of no sure way to turn that off from outside. We
  tell Claude Code to leave them aside and give it only its tools for reading and searching, with the options its
  adapter has for that
- repro tests that `.wrkr.yml` switches on (`verify`); they run in a container

Known limits:

- `wrkr verify` and `wrkr fix` run the project's code with your rights and your environment. `wrkr check`
  includes verify when you gave it a start command or an address (`--start`, `--url`, `WRKR_VERIFY_START`,
  `WRKR_PREVIEW_URL`). For a project you do not trust, use the commands above, or
  `wrkr check --checks review,security`.
- Over MCP, `verify_change` runs the command that the coding agent gives it (`start`) with your rights, and types the
  test login you set (`WRKR_VERIFY_USER`, `WRKR_VERIFY_PASSWORD`) into the address the agent names: allow that tool
  only where you would allow your agent a shell.
- Your yes is for a folder and the address its `origin` names; all worktrees of a repository share it. Without an
  `origin`, or without git, it is for the folder alone: another project you put in the same place later has it too.
- A project unpacked inside one of your own repositories: git does not have its `.env`, so that counts as yours, and a
  link in it may lead to other files of your repository. Unpack it somewhere else.
- A coding agent that reviews may read every file in the project's folder with its own tools, your own `.env` there too:
  not every agent asks us before it does.
- Without a git repository nobody can tell your `.env` from the project's files: `wrkr security` and `wrkr fix` may show it
  to the AI when a finding is in it, and a page of a site that wrkr serves can ask for it.
- The scanner started by itself (`thewrkr-security`, `wrkr-security`) writes where `--output`, `--sarif` and `-o` say, also
  through a link that is there.
- `wrkr check` and `wrkr accessibility` open the addresses that `.wrkr.yml` names, also inside your network.
- Git obeys the settings in a project's own `.git/config`, and those can start programs. A clone does not bring
  them. An archive or a copied folder with a `.git` in it does.
- A folder in the project can look like a git repository of its own, with such settings in it. We tell git not to take
  it for one (`safe.bareRepository`), which git knows since 2.38. With an older git, do not start wrkr inside a folder
  of a project you do not trust, only at its top.
- `npx thewrkr` or `npm run` inside a project: npm reads that project's `.npmrc` and `node_modules` before the
  wrkr starts. Use an installed copy (`npm i -g thewrkr`).
- The command in `WRKR_AGENT_CMD` is yours. What that agent loads from the project, we do not know.
- An address you name yourself (`WRKR_AI_URL`, `--ai endpoint:<address>`) gets the code, and `WRKR_AI_KEY` when it is
  set. It does not get your key for Anthropic or OpenAI. `ANTHROPIC_BASE_URL` is another matter: Anthropic's own
  library reads it together with `ANTHROPIC_API_KEY`, so who sets both sends that key there.
- With `--post` or `wrkr fix --pr` run by hand, `WRKR_GIT_TOKEN` goes to the server that the project's `origin`
  names. That it is GitHub or GitLab is guessed from the server's name. In a copy you did not clone yourself, look at
  `git remote -v` first, or name the server with `WRKR_GIT_URL`.
- A `.env` that git does not have counts as yours, also when a script of the project wrote it.
- To know where a link leads, we ask the system. On Windows a link can lead to a network address, and the system may
  contact that server, before we leave the link out.

Out of scope: findings in third-party dependencies that have no impact on the wrkr (report those
upstream), and denial of service by scanning very large sites on your own machine.
